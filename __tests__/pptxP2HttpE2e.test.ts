import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { get as httpGet, type ClientRequest } from 'node:http';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import type { Presentation } from '../src/types/presentation';
import type { PptxPackageManifest } from '../src/types/pptx';
import { generatePresentationSteps } from '../src/utils/navigationUtils';
import { createSelectStepCommand } from '../src/utils/pptxNavigation';
import { splitPptxSlide } from '../src/utils/pptxAuthoring';
import { prepareSyntheticPptxInDataDir } from './helpers/pptxTestFixtures';

type Message = Record<string, unknown>;

interface ControlClient {
  ws: WebSocket;
  messages: Message[];
  welcome: Message;
}

interface SseStream {
  events: Message[];
  ended: boolean;
  error?: Error;
}

let child: ChildProcess | null = null;
const tempDirs: string[] = [];
const sockets: WebSocket[] = [];
const streams: ClientRequest[] = [];

const getFreePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const server = createServer();
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close(() => reject(new Error('Failed to get ephemeral port')));
        return;
      }
      const { port } = address;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });

const startIsolatedServer = async (
  dataDir: string,
  extraEnv: Record<string, string> = {},
): Promise<string> => {
  const port = await getFreePort();
  child = spawn(process.execPath, ['server/local-server.mjs'], {
    cwd: process.cwd(),
    stdio: 'ignore',
    windowsHide: true,
    env: {
      ...process.env,
      SEFER_DATA_DIR: dataDir,
      SEFER_PORT: String(port),
      SEFER_REQUIRE_AUTH: 'false',
      SEFER_LIVE_AUDIO_ENABLED: 'false',
      SEFER_VOICE_SCRIPTURE_ENABLED: 'false',
      SEFER_SESSION_ACCESS_DEFAULT: 'PUBLIC',
      ...extraEnv,
    },
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  await vi.waitFor(
    async () => {
      expect(child!.exitCode).toBeNull();
      const health = await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(400) });
      expect(health.ok).toBe(true);
    },
    { timeout: 6000, interval: 60 },
  );
  return baseUrl;
};

const waitForWs = (client: { messages: Message[] }, predicate: (m: Message) => boolean) =>
  vi.waitFor(() => {
    const found = client.messages.find(predicate);
    expect(found).toBeDefined();
    return found!;
  });

const connectControl = async (baseUrl: string): Promise<ControlClient> => {
  const ws = new WebSocket(`${baseUrl.replace('http:', 'ws:')}/ws?role=control`);
  sockets.push(ws);
  const messages: Message[] = [];
  ws.on('message', (raw) => messages.push(JSON.parse(raw.toString())));
  await new Promise<void>((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  const welcome = await waitForWs({ messages }, (m) => m.type === 'WELCOME');
  expect(welcome.controlState).toBe('PRINCIPAL');
  return { ws, messages, welcome };
};

const postJson = (
  baseUrl: string,
  route: string,
  body: unknown,
  headers: Record<string, string> = {},
) =>
  fetch(`${baseUrl}${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });

const sendCommand = (baseUrl: string, control: ControlClient, payload: Message) =>
  postJson(
    baseUrl,
    '/api/command',
    { type: 'REMOTE_COMMAND', clientId: control.welcome.clientId, payload },
    { 'X-Sefer-Operator-Credential': String(control.welcome.operatorCredential) },
  );

const openAudienceSse = async (baseUrl: string): Promise<{ credential: string; stream: SseStream }> => {
  const accessRes = await postJson(baseUrl, '/api/audience/access/bootstrap', {});
  expect(accessRes.status).toBe(200);
  const access = (await accessRes.json()) as { credential: string };

  const ticketRes = await postJson(
    baseUrl,
    '/api/audience/sse-ticket',
    { purpose: 'STATE' },
    { Authorization: `Bearer ${access.credential}` },
  );
  expect(ticketRes.status).toBe(200);
  const { ticket } = (await ticketRes.json()) as { ticket: string };

  const stream: SseStream = { events: [], ended: false };
  const req = httpGet(`${baseUrl}/api/audience/events?ticket=${encodeURIComponent(ticket)}`, (res) => {
    if (res.statusCode !== 200) {
      stream.error = new Error(`SSE HTTP ${res.statusCode}`);
    }
    let buffer = '';
    res.setEncoding('utf8');
    res.on('data', (chunk: string) => {
      buffer += chunk;
      let idx: number;
      while ((idx = buffer.indexOf('\n\n')) !== -1) {
        const frame = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        const data = frame
          .split('\n')
          .filter((l) => l.startsWith('data: '))
          .map((l) => l.slice(6))
          .join('\n');
        if (!data || data === 'heartbeat') continue;
        stream.events.push(JSON.parse(data));
      }
    });
    res.on('end', () => {
      stream.ended = true;
    });
    res.on('error', (err) => {
      stream.error = err;
    });
  });
  req.on('error', (err) => {
    stream.error = err;
  });
  streams.push(req);
  await vi.waitFor(() => {
    expect(stream.error).toBeUndefined();
    expect(stream.events.length).toBeGreaterThanOrEqual(1);
  });
  return { credential: access.credential, stream };
};

afterEach(async () => {
  for (const s of streams.splice(0, streams.length)) {
    s.destroy();
  }
  for (const ws of sockets.splice(0, sockets.length)) {
    try {
      ws.close();
    } catch {
      // ignore
    }
  }
  if (child && child.exitCode === null) {
    const proc = child;
    child = null;
    proc.kill('SIGTERM');
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        try {
          proc.kill('SIGKILL');
        } catch {
          // ignore
        }
        resolve();
      }, 2500);
      proc.once('exit', () => {
        clearTimeout(t);
        resolve();
      });
    });
  }
  child = null;
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('P2 HTTP + WebSocket + SSE End-to-End Integration', () => {
  it('publishes timed P4 anchors and pause boundaries to Audience without Presenter', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sefer-p4-http-'));
    tempDirs.push(dataDir);
    const { manifest, packageId } = await prepareSyntheticPptxInDataDir(dataDir, [
      { title: 'Timed A', advanceMs: 250, backgroundAudio: true }, { title: 'Timed B', advanceMs: 1200, transitionDurationMs: 0 },
    ]);
    expect(manifest.capabilities.timed).toBe(true);
    expect(manifest.timing?.motions[1]).toMatchObject({ target: { pageIndex: 1, completedGroups: 0 }, effectiveStartMs: 250, durationMs: 500 });
    expect(manifest.timing?.stops[1].positionMs).toBe(750);
    const linked = manifest.audio.find((item) => item.role === 'background');
    expect(linked?.timing).toEqual({ startMs: 0, endMs: 1000, resourceOffsetMs: 0 });
    const presentation: Presentation = {
      id: 'P4 fixture', title: 'Timed', background: '', fontScale: 1, mode: 'trilingual',
      slides: [{
        id: 'timed', label: 'Timed', lines: [], type: 'pptx',
        pptx: { packageId, range: { first: manifest.stops[0], last: manifest.stops[1] }, playback: 'timed', excludedStops: [], background: { mode: 'independent' } },
      }],
    };
    const baseUrl = await startIsolatedServer(dataDir);
    const etag = (await fetch(`${baseUrl}/api/presentations`)).headers.get('etag')!;
    expect((await postJson(baseUrl, '/api/presentations', [presentation], { 'If-Match': etag })).status).toBe(200);
    const control = await connectControl(baseUrl);
    const headers = { 'X-Sefer-Operator-Credential': String(control.welcome.operatorCredential) };
    const legacyAttempt = { clientId: 'fixture', presentation, slideIndex: 0, pptxState: null };
    expect((await postJson(baseUrl, '/api/state', legacyAttempt, headers)).status).toBe(409);
    const latestTimeline = () => control.messages.findLast((message) => message.type === 'AUDIO_TIMELINE_STATE')?.timeline as Message | undefined;
    control.ws.send(JSON.stringify({ type: 'AUDIO_TIMELINE_ACTION', action: { type: 'SET_TRACK', audioSrc: '/audio/fixture.mp3' } }));
    await vi.waitFor(() => expect(latestTimeline()?.audioSrc).toBe('/audio/fixture.mp3'));
    control.ws.send(JSON.stringify({ type: 'AUDIO_TIMELINE_ACTION', action: { type: 'PLAY' } }));
    await vi.waitFor(() => expect(latestTimeline()?.status).toBe('playing'));
    const generalBefore = latestTimeline();
    const audience = await openAudienceSse(baseUrl);
    const read = async () => (await (await fetch(`${baseUrl}/api/audience/state`)).json()).pptxState;
    expect((await sendCommand(baseUrl, control, { command: 'SELECT_PRESENTATION_AND_SLIDE', presentation, slideIndex: 0 })).status).toBe(200);
    const idle = await read();
    expect(idle.transport).toMatchObject({ status: 'idle', endPositionSec: 1.95 });
    const payload = { command: 'PPTX_TRANSPORT', action: 'PLAY', instanceId: idle.instanceId, expectedVersion: idle.transport.version };
    expect((await sendCommand(baseUrl, control, payload)).status).toBe(200);
    expect((await sendCommand(baseUrl, control, payload)).status).toBe(400);
    const playing = await read();
    expect(playing.transport.status).toBe('playing');
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, playing.transport.baseServerTimeMs + 340 - Date.now())));
    const pause = { ...payload, action: 'PAUSE', expectedVersion: playing.transport.version };
    expect((await sendCommand(baseUrl, control, pause)).status).toBe(200);
    await vi.waitFor(() => {
      const events = audience.stream.events.map((event) => event.pptxState as typeof idle);
      expect(events.some((state) => state?.transport?.pendingPause?.positionSec === 0.75)).toBe(true);
      expect(events.at(-1)?.transport?.status).toBe('paused');
    }, { timeout: 2400 });
    const paused = await read();
    expect(paused.stop).toEqual(manifest.stops[1]);
    expect(paused.transport.basePositionSec).toBe(0.75);
    const reconnected = await openAudienceSse(baseUrl);
    expect(reconnected.stream.events.at(-1)?.pptxState).toEqual(paused);
    expect((await sendCommand(baseUrl, control, { ...payload, action: 'STOP', expectedVersion: paused.transport.version })).status).toBe(200);
    expect(await read()).toMatchObject({ stop: manifest.stops[0], transport: { status: 'idle', basePositionSec: 0 } });
    expect(latestTimeline()).toEqual(generalBefore);

    const edited = structuredClone(presentation);
    edited.slides[0].pptx!.background = { mode: 'linked', occurrenceId: linked!.occurrenceId };
    expect((await sendCommand(baseUrl, control, { command: 'SELECT_PRESENTATION_AND_SLIDE', presentation: edited, slideIndex: 0 })).status).toBe(200);
    await vi.waitFor(() => expect(latestTimeline()?.status).toBe('idle'));
    const linkedState = await read();
    expect(linkedState.instanceId).not.toBe(idle.instanceId);
    expect((await postJson(baseUrl, '/api/state', { clientId: 'fixture', slideIndex: 0, pptxState: linkedState }, headers)).status).toBe(409);
    expect((await sendCommand(baseUrl, control, { command: 'AUDIO_STATE_CHANGE', state: { isPlaying: true } })).status).toBe(409);
    expect((await sendCommand(baseUrl, control, { command: 'SELECT_PRESENTATION_AND_SLIDE', presentation: null, slideIndex: -1 })).status).toBe(200);
    expect(await read()).toBeNull();
    expect(latestTimeline()?.status).toBe('idle');
  });

  it('persists P3 split ranges/exclusions with ETags and projects native filtered stops without Presenter', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sefer-p3-http-'));
    tempDirs.push(dataDir);
    const { manifest, packageId } = await prepareSyntheticPptxInDataDir(dataDir, [{ title: 'P3', clickGroups: 5 }]);
    const original: Presentation = { id: 'p3-http', title: 'P3', background: '', mode: 'trilingual', fontScale: 1, slides: [{ id: 'block', type: 'pptx', label: 'PPTX', lines: [], pptx: { packageId, range: { first: manifest.stops[0], last: manifest.stops[5] }, excludedStops: [manifest.stops[1]], playback: 'manual', background: { mode: 'none' } } }] };
    const edited: Presentation = { ...original, slides: splitPptxSlide(original.slides[0], manifest.stops[3], manifest, 'block-2') };
    const baseUrl = await startIsolatedServer(dataDir);
    const initial = await fetch(`${baseUrl}/api/presentations`);
    const saved = await postJson(baseUrl, '/api/presentations', [edited], { 'If-Match': initial.headers.get('etag')! });
    expect(saved.status).toBe(200);
    const roundtrip = await (await fetch(`${baseUrl}/api/presentations`)).json();
    expect(roundtrip).toEqual([edited]);
    const draft = structuredClone(edited);
    draft.slides[0].label = 'Unsaved draft';
    const conflict = await postJson(baseUrl, '/api/presentations', [draft], { 'If-Match': initial.headers.get('etag')! });
    expect(conflict.status).toBe(412);
    expect(await (await fetch(`${baseUrl}/api/presentations`)).json()).toEqual([edited]);
    expect(draft.slides[0].label).toBe('Unsaved draft');
    const invalid = structuredClone(edited);
    invalid.slides[0].pptx!.excludedStops = [{ pageIndex: 0, completedGroups: 99 }];
    expect((await postJson(baseUrl, '/api/presentations', [invalid], { 'If-Match': saved.headers.get('etag')! })).status).toBe(400);
    expect(await (await fetch(`${baseUrl}/api/presentations`)).json()).toEqual([edited]);

    const control = await connectControl(baseUrl);
    const audience = await openAudienceSse(baseUrl);
    const steps = generatePresentationSteps(edited, new Map([[packageId, manifest]]));
    expect(steps).toHaveLength(5);
    expect((await sendCommand(baseUrl, control, { command: 'SELECT_PRESENTATION_AND_SLIDE', presentation: edited, slideIndex: 0 })).status).toBe(200);
    const state = async () => (await (await fetch(`${baseUrl}/api/audience/state`)).json()) as { pptxState: { instanceId: string; stop: unknown }; presentation: { slides: Array<{ id: string }> } };
    const first = await state();
    expect((await sendCommand(baseUrl, control, createSelectStepCommand(edited, steps, 1) as unknown as Message)).status).toBe(200);
    expect((await state()).pptxState.stop).toEqual(manifest.stops[2]);
    expect((await sendCommand(baseUrl, control, createSelectStepCommand(edited, steps, 2) as unknown as Message)).status).toBe(200);
    const next = await state();
    expect(next.pptxState.stop).toEqual(manifest.stops[3]);
    expect(next.pptxState.instanceId).toBe(first.pptxState.instanceId);
    expect(next.presentation.slides[0].id).toBe('block-2');
    await vi.waitFor(() => expect((audience.stream.events.at(-1)?.pptxState as Message)?.stop).toEqual(manifest.stops[3]));
    const stale = createSelectStepCommand(original, generatePresentationSteps(original, new Map([[packageId, manifest]])), 2);
    expect((await sendCommand(baseUrl, control, stale as unknown as Message)).status).toBe(400);
    expect((await state()).pptxState).toEqual(next.pptxState);
    // A new SSE subscriber gets the current pose without replaying historical clicks.
    const reconnected = await openAudienceSse(baseUrl);
    expect((reconnected.stream.events.at(-1)?.pptxState as Message)?.stop).toEqual(manifest.stops[3]);
    expect((reconnected.stream.events.at(-1)?.pptxState as Message)?.instanceId).toBe(first.pptxState.instanceId);
    expect(fs.readdirSync(path.join(dataDir, 'public/pptx/packages'), { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name)).toEqual([packageId]);
  });

  it('completes Control -> Audience projection with Presenter disconnected, enforces security whitelist, ETag, and late-join recovery', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sefer-p2-e2e-'));
    tempDirs.push(dataDir);

    const prepared = await prepareSyntheticPptxInDataDir(dataDir, [
      { title: 'Diapositiva Uno', clickGroups: 1, withImage: true, notesText: 'Solo privado' },
      { title: 'Diapositiva Dos', clickGroups: 1, notesText: 'Otra nota privada' },
    ]);
    const packageId = prepared.packageId;
    const manifest = prepared.manifest;

    // Create an unapproved leftover file inside the package dir & an unreferenced file in assets
    const unapprovedPkgFile = path.join(dataDir, 'public', 'pptx', 'packages', packageId, 'secret-note.txt');
    fs.writeFileSync(unapprovedPkgFile, 'TOP SECRET');
    const strayAsset = path.join(dataDir, 'public', 'pptx', 'assets', `${'f'.repeat(64)}.png`);
    fs.writeFileSync(strayAsset, 'not-referenced');

    const baseUrl = await startIsolatedServer(dataDir);

    // 1. Registry endpoints & exclusion from /api/backgrounds & /api/audio
    const pkgListRes = await fetch(`${baseUrl}/api/pptx/packages`);
    expect(pkgListRes.status).toBe(200);
    expect(pkgListRes.headers.get('cache-control')).toBe('no-store');
    const pkgList = (await pkgListRes.json()) as {
      available: boolean;
      packages: Array<{ packageId: string; sourceName: string | null; pageCount: number; stopCount: number }>;
      errors: unknown[];
    };
    expect(pkgList.available).toBe(true);
    expect(pkgList.errors).toEqual([]);
    expect(pkgList.packages).toHaveLength(1);
    expect(pkgList.packages[0].packageId).toBe(packageId);
    expect(pkgList.packages[0].sourceName).toBe(path.basename(prepared.sourceFile));
    expect(pkgList.packages[0].pageCount).toBe(2);
    expect(pkgList.packages[0].stopCount).toBe(4);

    const pkgGetRes = await fetch(`${baseUrl}/api/pptx/packages/${packageId}`);
    expect(pkgGetRes.status).toBe(200);
    const pkgDetail = (await pkgGetRes.json()) as { available: boolean; package: PptxPackageManifest };
    expect(pkgDetail.available).toBe(true);
    expect(pkgDetail.package.packageId).toBe(packageId);

    const bgList = (await (await fetch(`${baseUrl}/api/backgrounds`)).json()) as string[];
    const audioList = (await (await fetch(`${baseUrl}/api/audio`)).json()) as string[];
    expect(bgList.some((p) => p.includes('pptx'))).toBe(false);
    expect(audioList.some((p) => p.includes('pptx'))).toBe(false);

    // 2. Static PPTX whitelist & CSP verification
    const entryRes = await fetch(`${baseUrl}/pptx/packages/${packageId}/${manifest.entryPath}`);
    expect(entryRes.status).toBe(200);
    expect(entryRes.headers.get('content-security-policy')).toContain("frame-ancestors 'self'");

    const manifestRes = await fetch(`${baseUrl}/pptx/packages/${packageId}/manifest.json`);
    expect(manifestRes.status).toBe(200);
    expect(manifestRes.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(await manifestRes.text()).not.toContain(path.basename(prepared.sourceFile));

    const imgAssetUrl = manifest.resources.find((r) => r.url.startsWith('/pptx/assets/'))!.url;
    const assetRes = await fetch(`${baseUrl}${imgAssetUrl}`);
    expect(assetRes.status).toBe(200);
    expect(assetRes.headers.get('content-security-policy')).toContain("default-src 'none'");

    expect((await fetch(`${baseUrl}/pptx/packages/${packageId}/secret-note.txt`)).status).toBe(404);
    expect((await fetch(`${baseUrl}${`/pptx/assets/${'f'.repeat(64)}.png`}`)).status).toBe(404);
    expect((await fetch(`${baseUrl}/pptx/private/something`)).status).toBe(404);

    // 3. Persistence round-trip with ETag / If-Match & package verification
    const initialGet = await fetch(`${baseUrl}/api/presentations`);
    const etag = initialGet.headers.get('etag');
    expect(etag).toBeTruthy();

    const mixedPresentation: Presentation = {
      id: 'pres-e2e-1',
      title: 'Culto con PPTX P2',
      background: '',
      mode: 'trilingual',
      fontScale: 1,
      slides: [
        { id: 's-title', label: 'Título', lines: ['Bienvenidos', '-', '-'] },
        {
          id: 's-pptx',
          label: 'PPTX',
          lines: [],
          type: 'pptx',
          pptx: {
            packageId,
            range: {
              first: manifest.stops[0],
              last: manifest.stops[manifest.stops.length - 1],
            },
            excludedStops: [],
            playback: 'manual',
            background: { mode: 'none' },
          },
        },
        {
          id: 's-quiz',
          label: 'Quiz 1',
          lines: ['Pregunta', '-', '-'],
          type: 'quiz',
          quizData: {
            question: 'Pregunta de prueba',
            timerSeconds: 30,
            randomize: false,
            multiSelect: false,
            options: [
              { id: 'A', text: 'Opción A', isCorrect: true },
              { id: 'B', text: 'Opción B', isCorrect: false },
            ],
          },
        },
      ],
    };

    // Stale If-Match rejected with 412
    const staleSaveRes = await postJson(
      baseUrl,
      '/api/presentations',
      [mixedPresentation],
      { 'If-Match': '"stale-etag"' },
    );
    expect(staleSaveRes.status).toBe(412);

    // Valid If-Match succeeds
    const saveRes = await postJson(
      baseUrl,
      '/api/presentations',
      [mixedPresentation],
      { 'If-Match': etag! },
    );
    expect(saveRes.status).toBe(200);
    expect(await saveRes.json()).toEqual({ success: true });

    const verifyGetRes = await fetch(`${baseUrl}/api/presentations`);
    expect(verifyGetRes.status).toBe(200);
    const savedCatalog = (await verifyGetRes.json()) as Presentation[];
    expect(savedCatalog[0].slides[1].type).toBe('pptx');
    expect(savedCatalog[0].slides[1].lines).toEqual([]);

    // Nonexistent packageId is rejected on save
    const badPres = structuredClone(mixedPresentation);
    badPres.slides[1].pptx!.packageId = 'e'.repeat(64);
    const newEtag = saveRes.headers.get('etag')!;
    const badSaveRes = await postJson(baseUrl, '/api/presentations', [badPres], { 'If-Match': newEtag });
    expect(badSaveRes.status).toBe(400);

    // 4. Control -> Audience (NO Presenter connected!)
    const control = await connectControl(baseUrl);
    const audience1 = await openAudienceSse(baseUrl);

    const manifestsMap = new Map<string, PptxPackageManifest>([[packageId, manifest]]);
    const steps = generatePresentationSteps(mixedPresentation, manifestsMap);
    expect(steps.map((s) => s.type)).toEqual([
      'normal',
      'pptx',
      'pptx',
      'pptx',
      'pptx',
      'quiz',
      'quiz',
      'quiz',
    ]);

    // Project slide 1 (first PPTX stop)
    const selectSlideRes = await sendCommand(baseUrl, control, {
      command: 'SELECT_PRESENTATION_AND_SLIDE',
      presentation: mixedPresentation,
      slideIndex: 1,
      direction: 'forward',
    });
    expect(selectSlideRes.status).toBe(200);

    await vi.waitFor(() => {
      const last = audience1.stream.events[audience1.stream.events.length - 1];
      const activeSlide = (last?.presentation as { slides?: Array<{ id?: string }> } | undefined)?.slides?.[0];
      expect(last?.slideIndex).toBe(0);
      expect(activeSlide?.id).toBe('s-pptx');
      expect((last?.pptxState as Message)?.stop).toEqual(manifest.stops[0]);
    });
    const firstBroadcast = audience1.stream.events[audience1.stream.events.length - 1];
    const firstPptxState = firstBroadcast.pptxState as {
      instanceId: string;
      operationId: string;
      stop: { pageIndex: number; completedGroups: number };
    };
    // Verify no raw HTML or binary leaked inside realtime state
    const serializedState = JSON.stringify(firstBroadcast);
    expect(serializedState).not.toContain('<html');
    expect(serializedState).not.toContain('pp-deck');

    // Step next -> stepIndex 2 (page 0, completedGroups 1)
    const step2Res = await sendCommand(
      baseUrl,
      control,
      createSelectStepCommand(mixedPresentation, steps, 2) as unknown as Message,
    );
    expect(step2Res.status).toBe(200);
    await vi.waitFor(() => {
      const last = audience1.stream.events[audience1.stream.events.length - 1];
      expect((last?.pptxState as Message)?.stop).toEqual(manifest.stops[1]);
    });
    const secondPptxState = audience1.stream.events[audience1.stream.events.length - 1]
      .pptxState as typeof firstPptxState;
    expect(secondPptxState.instanceId).toBe(firstPptxState.instanceId);
    expect(secondPptxState.operationId).not.toBe(firstPptxState.operationId);

    // Direct jump -> stepIndex 4 (page 1, completedGroups 1)
    const step4Res = await sendCommand(
      baseUrl,
      control,
      createSelectStepCommand(mixedPresentation, steps, 4) as unknown as Message,
    );
    expect(step4Res.status).toBe(200);
    await vi.waitFor(() => {
      const last = audience1.stream.events[audience1.stream.events.length - 1];
      expect((last?.pptxState as Message)?.stop).toEqual(manifest.stops[3]);
    });

    // Step backward -> stepIndex 3 (page 1, completedGroups 0)
    const step3Res = await sendCommand(
      baseUrl,
      control,
      createSelectStepCommand(mixedPresentation, steps, 3) as unknown as Message,
    );
    expect(step3Res.status).toBe(200);
    await vi.waitFor(() => {
      const last = audience1.stream.events[audience1.stream.events.length - 1];
      expect((last?.pptxState as Message)?.stop).toEqual(manifest.stops[2]);
    });

    // Reject stale pptxTarget over HTTP command without changing Audience state
    const staleCmdRes = await sendCommand(baseUrl, control, {
      command: 'SELECT_STEP',
      stepIndex: 2,
      pptxTarget: {
        presentationId: mixedPresentation.id,
        slideId: 's-pptx',
        packageId,
        stop: manifest.stops[0], // mismatches step 2
      },
    });
    expect(staleCmdRes.status).toBe(400);

    // Late-joiner Audience 2 recovers exact current stop & instanceId immediately
    const audience2StateRes = await fetch(`${baseUrl}/api/audience/state`);
    expect(audience2StateRes.status).toBe(200);
    const audience2State = (await audience2StateRes.json()) as {
      slideIndex: number;
      stepIndex: number;
      presentation?: { slides?: Array<{ id?: string }> };
      pptxState: { instanceId: string; stop: { pageIndex: number; completedGroups: number } };
    };
    expect(audience2State.slideIndex).toBe(0);
    expect(audience2State.presentation?.slides?.[0]?.id).toBe('s-pptx');
    expect(audience2State.pptxState.instanceId).toBe(firstPptxState.instanceId);
    expect(audience2State.pptxState.stop).toEqual(manifest.stops[2]);

    // Regression: step onto legacy quiz slide clears pptxState
    const stepQuizRes = await sendCommand(baseUrl, control, {
      command: 'SELECT_STEP',
      stepIndex: 5,
    });
    expect(stepQuizRes.status).toBe(200);
    await vi.waitFor(() => {
      const last = audience1.stream.events[audience1.stream.events.length - 1];
      const activeSlide = (last?.presentation as { slides?: Array<{ id?: string }> } | undefined)?.slides?.[0];
      expect(activeSlide?.id).toBe('s-quiz');
      expect(last?.pptxState).toBeNull();
    });
  }, 20000);

  it('degrades gracefully when modules/pptx is absent while keeping core presentations and Audience functional', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sefer-p2-nomod-'));
    tempDirs.push(dataDir);

    const baseUrl = await startIsolatedServer(dataDir, {
      SEFER_PPTX_MODULE_DIR: path.join(dataDir, 'nonexistent-pptx-module'),
    });

    const pkgListRes = await fetch(`${baseUrl}/api/pptx/packages`);
    expect(pkgListRes.status).toBe(200);
    const pkgList = (await pkgListRes.json()) as { available: boolean; reason: string; packages: unknown[] };
    expect(pkgList.available).toBe(false);
    expect(pkgList.reason).toBe('PPTX_MODULE_UNAVAILABLE');
    expect(pkgList.packages).toEqual([]);

    // Non-PPTX catalog works normally
    const initGet = await fetch(`${baseUrl}/api/presentations`);
    const etag = initGet.headers.get('etag')!;
    const normalPres: Presentation = {
      id: 'pres-legacy',
      title: 'Solo Texto',
      background: '',
      mode: 'standard',
      fontScale: 1,
      slides: [{ id: 's-1', label: '1', lines: ['Shalom', '-', '-'] }],
    };
    const saveNormal = await postJson(baseUrl, '/api/presentations', [normalPres], { 'If-Match': etag });
    expect(saveNormal.status).toBe(200);

    // PPTX catalog save rejects cleanly (503) without corrupting stored catalog
    const pptxPres: Presentation = {
      id: 'pres-pptx',
      title: 'Con PPTX',
      background: '',
      mode: 'standard',
      fontScale: 1,
      slides: [
        {
          id: 's-p',
          label: 'P1',
          lines: [],
          type: 'pptx',
          pptx: {
            packageId: 'a'.repeat(64),
            range: {
              first: { pageIndex: 0, completedGroups: 0 },
              last: { pageIndex: 0, completedGroups: 0 },
            },
            excludedStops: [],
            playback: 'manual',
            background: { mode: 'none' },
          },
        },
      ],
    };
    const savePptx = await postJson(
      baseUrl,
      '/api/presentations',
      [pptxPres],
      { 'If-Match': saveNormal.headers.get('etag')! },
    );
    expect(savePptx.status).toBe(503);
    const afterGet = (await (await fetch(`${baseUrl}/api/presentations`)).json()) as Presentation[];
    expect(afterGet).toHaveLength(1);
    expect(afterGet[0].id).toBe('pres-legacy');
  }, 15000);

  it('uploads and prepares a .pptx file via /api/pptx/upload and lists/prepares private/pptx sources', async () => {
    const helperDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sefer-p2-src-'));
    tempDirs.push(helperDir);
    const { sourceFile: src1 } = await prepareSyntheticPptxInDataDir(helperDir, [{ title: 'Uploaded Deck' }, { title: 'Slide 2' }]);
    const { sourceFile: src2 } = await prepareSyntheticPptxInDataDir(helperDir, [{ title: 'Manual Drop' }]);
    const buf = fs.readFileSync(src1);
    const manualBuf = fs.readFileSync(src2);

    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sefer-p2-upload-'));
    tempDirs.push(dataDir);
    const baseUrl = await startIsolatedServer(dataDir);

    const uploadRes = await fetch(`${baseUrl}/api/pptx/upload`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-File-Name': encodeURIComponent('Mi Presentación.pptx'),
      },
      body: new Uint8Array(buf),
    });
    expect(uploadRes.status).toBe(200);
    const uploaded = (await uploadRes.json()) as { ok: boolean; fileName: string; package: { packageId: string; pageCount: number } };
    expect(uploaded.ok).toBe(true);
    expect(uploaded.fileName).toBe('Mi Presentación.pptx');
    expect(uploaded.package.pageCount).toBe(2);
    expect(fs.existsSync(path.join(dataDir, 'private', 'pptx', 'Mi Presentación.pptx'))).toBe(true);

    // Drop a second .pptx directly into private/pptx and verify discovery + /api/pptx/prepare
    fs.writeFileSync(path.join(dataDir, 'private', 'pptx', 'Manual.pptx'), manualBuf);
    const catalogRes = await fetch(`${baseUrl}/api/pptx/packages`);
    const catalog = (await catalogRes.json()) as { sources: Array<{ fileName: string; preparedPackageId: string | null }> };
    const manualEntry = catalog.sources.find((s) => s.fileName === 'Manual.pptx');
    expect(manualEntry?.preparedPackageId).toBeNull();

    const prepRes = await postJson(baseUrl, '/api/pptx/prepare', { fileName: 'Manual.pptx' });
    expect(prepRes.status).toBe(200);
    const prepared = (await prepRes.json()) as { ok: boolean; package: { packageId: string; pageCount: number } };
    expect(prepared.ok).toBe(true);
    expect(prepared.package.pageCount).toBe(1);

    // Delete unused prepared package succeeds while keeping original in private/pptx
    const delUnused = await fetch(`${baseUrl}/api/pptx/packages/${prepared.package.packageId}`, {
      method: 'DELETE',
    });
    expect(delUnused.status).toBe(200);
    expect(fs.existsSync(path.join(dataDir, 'private', 'pptx', 'Manual.pptx'))).toBe(true);
    expect(fs.existsSync(path.join(dataDir, 'public', 'pptx', 'packages', prepared.package.packageId))).toBe(false);

    // Deleting a package referenced by a saved presentation returns 409
    const initEtag = (await fetch(`${baseUrl}/api/presentations`)).headers.get('etag')!;
    const saveRes = await postJson(
      baseUrl,
      '/api/presentations',
      [
        {
          id: 'pres-ref',
          title: 'En Uso',
          background: '',
          mode: 'standard',
          fontScale: 1,
          slides: [
            {
              id: 's-ref',
              label: '1',
              lines: [],
              type: 'pptx',
              pptx: {
                packageId: uploaded.package.packageId,
                range: { first: { pageIndex: 0, completedGroups: 0 }, last: { pageIndex: 1, completedGroups: 0 } },
                excludedStops: [],
                playback: 'manual',
                background: { mode: 'none' },
              },
            },
          ],
        },
      ],
      { 'If-Match': initEtag },
    );
    expect(saveRes.status).toBe(200);
    const delInUse = await fetch(`${baseUrl}/api/pptx/packages/${uploaded.package.packageId}`, {
      method: 'DELETE',
    });
    expect(delInUse.status).toBe(409);
  }, 20000);
});
