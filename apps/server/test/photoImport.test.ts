import Anthropic from '@anthropic-ai/sdk';
import { parseDelimited, guessMapping, readRows, type PhotoImportResult } from '@cbt/core';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { openDatabase } from '../src/db';
import { sniff, type ClaudeClient } from '../src/photoImport';
import { Client, createLocation, invite, setupAdmin, testApp } from './helpers';

// Import from a photo: what is sent to Claude, how its answer becomes rows for the importer, and
// what happens when it can't answer. A stand-in client takes the SDK's place: no network.

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 1)]);
const PDF = Buffer.from('%PDF-1.7 pretend schedule');
const OCTET = { 'content-type': 'application/octet-stream' };

const GOOD = {
  is_directory: true,
  panel: 'LP-1A',
  rows: [
    { circuit: '1', label: 'Lab 110  receptacles', amps: '20', poles: '1' },
    { circuit: '2,4', label: 'Water\theater', amps: '30A', poles: '2' },
    { circuit: '3', label: 'SPARE', amps: '', poles: '' },
    { circuit: '', label: 'no circuit number', amps: '20', poles: '1' },
  ],
  note: '',
};

class FakeClaude implements ClaudeClient {
  calls: Anthropic.MessageCreateParamsNonStreaming[] = [];
  reply: unknown = GOOD;
  stop: Anthropic.Message['stop_reason'] = 'end_turn';
  error: unknown = null;
  messages = {
    create: async (body: Anthropic.MessageCreateParamsNonStreaming) => {
      this.calls.push(body);
      if (this.error) throw this.error;
      const text = typeof this.reply === 'string' ? this.reply : JSON.stringify(this.reply);
      return {
        stop_reason: this.stop,
        content: [{ type: 'text', text, citations: null }] as Anthropic.Message['content'],
      };
    },
  };
}

const apps: { close(): Promise<unknown> }[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((a) => a.close()));
});

async function withClaude(env: Record<string, string> = {}) {
  const claude = new FakeClaude();
  const config = loadConfig({ DATA_DIR: '/tmp/unused', ANTHROPIC_API_KEY: 'test-key', ...env });
  const app = await buildApp(config, openDatabase(':memory:'), { logger: false, claudeClient: claude });
  apps.push(app);
  const admin = await setupAdmin(app);
  const send = (buf: Buffer = JPEG, c: Client = admin) => c.req('POST', '/api/import/photo', buf, OCTET);
  return { app, admin, claude, send };
}

describe('import from a photo', () => {
  it('is off without a key', async () => {
    const { app } = await testApp();
    apps.push(app);
    const admin = await setupAdmin(app);
    expect((await admin.get('/api/auth/config')).body.photoImport).toBe(false);
    expect((await admin.req('POST', '/api/import/photo', JPEG, OCTET)).status).toBe(404);
    expect(loadConfig({}).claude).toBeNull();
    expect(() => loadConfig({ ANTHROPIC_API_KEY: 'k', ANTHROPIC_BASE_URL: 'gateway:8011' })).toThrow(
      /ANTHROPIC_BASE_URL/,
    );
    expect(
      loadConfig({ ANTHROPIC_API_KEY: 'k', ANTHROPIC_BASE_URL: 'http://gw:8011/', CLAUDE_DAILY_LIMIT: '0' }).claude,
    ).toEqual({
      apiKey: 'k',
      baseUrl: 'http://gw:8011',
      model: 'claude-haiku-5-5',
      timeoutSeconds: 90,
      dailyLimit: 0,
    });
  });

  it('turns a directory into rows the importer reads', async () => {
    const { admin, claude, send } = await withClaude();
    expect((await admin.get('/api/auth/config')).body.photoImport).toBe(true);
    const r = await send();
    expect(r.status).toBe(200);
    const body = r.body as PhotoImportResult;
    expect(body).toEqual({
      text: 'Circuit\tDescription\tAmps\tPoles\n1\tLab 110 receptacles\t20\t1\n2,4\tWater heater\t\t2\n3\tSPARE\t\t',
      rows: 3,
      panel: 'LP-1A',
      note: '',
    });
    // The text goes through the ordinary import: header recognised, a 2-pole breaker on 2 and 4.
    const cells = parseDelimited(body.text);
    const imported = readRows(cells.slice(1), guessMapping(cells[0]!), { panelName: 'LP-1A', defaultAmps: 20 }, 2);
    expect(imported).toHaveLength(1);
    expect(imported[0]!.breakers.map((b) => [b.position, b.poles])).toEqual([
      [1, 1],
      [2, 2],
      [3, 1],
    ]);
    expect(imported[0]!.breakers[1]!.values.label).toBe('Water heater');

    const sent = claude.calls[0]!;
    expect(sent.model).toBe('claude-haiku-5-5');
    expect(sent.output_config?.format?.type).toBe('json_schema');
    const content = sent.messages[0]!.content as Anthropic.ContentBlockParam[];
    expect(content[0]).toEqual({
      type: 'image',
      source: { type: 'base64', media_type: 'image/jpeg', data: JPEG.toString('base64') },
    });
    // Only the picture and the fixed instructions go out: nothing from the database.
    expect(JSON.stringify(sent)).not.toContain('admin');

    await send(PDF);
    expect((claude.calls[1]!.messages[0]!.content as Anthropic.ContentBlockParam[])[0]!.type).toBe('document');
  });

  it('says so plainly when there is nothing to read', async () => {
    const { claude, send } = await withClaude();
    expect((await send(Buffer.from('just some text, not a picture'))).status).toBe(400);
    expect(claude.calls).toHaveLength(0);
    expect(sniff(Buffer.from('RIFF0000WEBPVP8 '))).toBe('image/webp');

    claude.reply = { is_directory: false, panel: '', rows: [], note: 'This is a photo of a cat.' };
    const r = await send();
    expect(r.status).toBe(400);
    expect(r.body.message).toBe('This is a photo of a cat.');

    claude.reply = 'not json';
    expect((await send()).status).toBe(503);
    claude.reply = GOOD;
    claude.stop = 'refusal';
    const refused = await send();
    expect(refused.status).toBe(503);
    expect(refused.body.message).toMatch(/Type or paste/);
  });

  it('pauses after a spent budget and stops at the daily limit', async () => {
    const { claude, send } = await withClaude();
    claude.error = new Anthropic.PaymentRequiredError(402, undefined, 'budget', new Headers());
    expect((await send()).status).toBe(503);
    claude.error = null;
    expect((await send()).status).toBe(503); // paused: not asked again
    expect(claude.calls).toHaveLength(1);

    const limited = await withClaude({ CLAUDE_DAILY_LIMIT: '1' });
    expect((await limited.send()).status).toBe(200);
    const over = await limited.send();
    expect(over.status).toBe(503);
    expect(over.body.message).toMatch(/enough pictures for today/);
    expect(limited.claude.calls).toHaveLength(1);
  });

  it('needs a signed-in editor', async () => {
    const { app, admin, claude, send } = await withClaude();
    expect((await new Client(app).req('POST', '/api/import/photo', JPEG, OCTET)).status).toBe(401);
    const company = await createLocation(admin, null, 'company', 'Acme');
    const site = await createLocation(admin, company, 'site', 'Campus');
    const viewer = await invite(app, admin, site, 'viewer', 'vera');
    expect((await send(JPEG, viewer)).status).toBe(403);
    expect(claude.calls).toHaveLength(0);
    const editor = await invite(app, admin, site, 'editor', 'ed');
    expect((await send(JPEG, editor)).status).toBe(200);
  });
});
