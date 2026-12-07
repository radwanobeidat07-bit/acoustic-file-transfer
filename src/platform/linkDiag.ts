/**
 * V9.4 "Fix connection": the drivers of the receive test, the transmit test and the self-test,
 * and the copyable report. The measurements and their interpretation live in src/diag/ (pure,
 * tested without audio); this file only runs them on the real microphone and speaker.
 *
 *   Receive test   this device transmits NOTHING (node silent, worker muted, no answers) while it
 *                  captures and decodes on every band, including the compatibility bands.
 *   Transmit test  this device plays the fixed sequence of src/diag/transmitTest.ts. It needs no
 *                  connection and expects no answer.
 *   Self-test      this device plays the quiet tones and one frame per quiet band and listens to
 *                  itself (nothing audible; no other device involved).
 *
 * Audible or more perceptible signals are played only when the user ticked the matching consent
 * for THIS run. Nothing here raises the output level above the user's setting.
 */
import { micDiagnosticsText, platformInfo } from '../audio/microphone';
import {
  BandTracker, diagnose, evidenceText, frameTable, MSG, rateClass, recommendProfile, selfFindings,
  type Finding, type Recommendation, type RxEvidence,
} from '../diag/receiveTest';
import { renderToneSweep, sweepSeconds, sweepTones, TONE_LEVEL, toneAmplitude, type ToneResult } from '../diag/toneSweep';
import {
  checkDiagFile, conditionFlags, conditionLabel, conditionProfile, DIAG_COPIES, DIAG_PHASE_OPEN, DIAG_PHASE_RELEASED, DIAG_PHASE_SELF, diagFileBytes, diagFileName,
  phaseConditions, QUIET_TEST_CHANNELS, testChannels, type DiagCondition, type DiagConsent,
} from '../diag/transmitTest';
import type { EngineSnapshot } from '../transfer/engine';
import { buildInfoText } from '../version';
import { AppKind, type AppFrame } from './appFrame';
import { channelTier, physicalChannel } from './channels';
import { profileLabel } from './linkProfile';
import type { RxEvent, RxMeta } from './node';
import { HelloOp } from './payloads';
import type { PlatformRuntime } from './runtime';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export interface RxTest {
  startedAt: number;
  tracker: BandTracker;
  tonesA: ToneResult[] | null;
  tonesB: ToneResult[] | null;
  /** Index into node.diagRx where this test starts. */
  diagFrom: number;
  directFile: 'verified' | 'altered' | 'not-received';
  outcomes: RxEvidence['app']['outcomes'];
  helloAccepted: number;
  peersBefore: number;
  /** The capture track's dropout count when the test's listener started (the count is per track). */
  dropped0: { frames: number; ms: number } | null;
}

export interface RxReport {
  at: number;
  evidence: RxEvidence;
  findings: Finding[];
  recommendation: Recommendation | null;
  /** Short id of the device whose transmit test was observed (null: none decoded). */
  from: number | null;
  /** Result of sending the recommendation to that device. */
  sent?: 'sending' | 'delivered' | 'not-confirmed';
}

export interface TxTest {
  state: 'running' | 'done' | 'cancelled' | 'failed';
  run: number;
  step: number;
  total: number;
  label: string;
  sent: number;
  failed: number;
  errors: string[];
  /** Test frames sent with the microphone open, and how many of them this device's own microphone decoded. */
  openSent: number;
  selfHeard: number;
  consent: DiagConsent;
  rate: number;
  micUsed: boolean;
  startedAt: number;
  seconds: number | null;
  fileSent: boolean;
}

/** The direct test file is played this many times in a transmit test. */
export const DIRECT_FILE_COPIES = 2;

export interface SelfTest {
  state: 'running' | 'done' | 'failed';
  label: string;
  tones: ToneResult[] | null;
  /** Own test frames sent per band key, and decoded by this device's own microphone. */
  sent: Record<string, number>;
  heard: Record<string, number>;
  findings: Finding[];
  error?: string;
}

export class LinkDiagnostics {
  rx: RxTest | null = null;
  report: RxReport | null = null;
  tx: TxTest | null = null;
  self: SelfTest | null = null;
  /** Latest tone measurement of the listening receiver (also outside a test, when it was started with tones). */
  private liveTones: { a: ToneResult[]; b: ToneResult[] } | null = null;

  constructor(private readonly rt: PlatformRuntime) {}

  /** The own receiver must listen with the test configuration (all bands, tone measurement, no answers). */
  get wantsTestConfig(): boolean {
    return !!this.rx || this.self?.state === 'running';
  }

  // ------------------------------------------------------------------ hooks from the runtime

  onSnapshot(s: EngineSnapshot): void {
    this.rx?.tracker.note(s);
  }

  onTones(a: ToneResult[], b: ToneResult[]): void {
    this.liveTones = { a, b };
    if (this.rx) { this.rx.tonesA = a; this.rx.tonesB = b; }
    if (this.self?.state === 'running') this.self.tones = a;
  }

  /** True: the file was a diagnostic test file (it never reaches the inbox). */
  onFile(name: string, bytes: Uint8Array): boolean {
    const d = checkDiagFile(name, bytes);
    if (!d) return false;
    if (this.rx) this.rx.directFile = d.intact ? 'verified' : 'altered';
    this.rt.linkLog.add('rx', `direct test file of run ${d.run} received and verified by SHA-256; contents ${d.intact ? 'as expected' : 'NOT as expected'}`);
    this.rt.touch();
    return true;
  }

  onRxEvent(e: RxEvent, hello: number | null): void {
    const rx = this.rx;
    if (!rx || e.kind === AppKind.Diag) return;
    rx.outcomes[e.outcome] = (rx.outcomes[e.outcome] ?? 0) + 1;
    if (e.kind === AppKind.Hello && e.outcome === 'accepted' && hello !== null && hello !== HelloOp.Confirm) rx.helloAccepted++;
  }

  onSelfHeard(f: AppFrame, meta: RxMeta): void {
    if (f.kind !== AppKind.Diag) return;
    if (this.tx?.state === 'running') this.tx.selfHeard++;
    if (this.self?.state === 'running' && meta.band) this.self.heard[meta.band] = (this.self.heard[meta.band] ?? 0) + 1;
  }

  // ------------------------------------------------------------------ receive test

  /** Start receive-only mode and the measurement. Call inside the user's tap. */
  async startReceiveTest(): Promise<void> {
    const rt = this.rt;
    if (this.rx) return;
    if (this.tx?.state === 'running' || this.self?.state === 'running') throw new Error('Another test is running on this device.');
    if (rt.externalListening) throw new Error('Home → Receive is using the microphone. Press Stop listening there, then start the receive test here.');
    await rt.init();
    const node = rt.node!;
    node.setSilent(true);
    this.report = null;
    this.rx = { startedAt: performance.now(), tracker: new BandTracker(), tonesA: null, tonesB: null, diagFrom: node.diagRx.length, directFile: 'not-received', outcomes: {}, helloAccepted: 0, peersBefore: node.peers.size, dropped0: null };
    rt.stopListening();
    await rt.startListening();
    if (!rt.ownListening) {
      this.rx = null;
      node.setSilent(false);
      throw new Error(rt.ownError ?? 'The microphone could not be started.');
    }
    rt.ownReceiver()?.setMuted(true);
    this.rx.dropped0 = rt.ownReceiver()?.inputFacts()?.dropped ?? null;
    rt.linkLog.add('note', 'receive test started: receive-only mode, this device transmits nothing');
    rt.touch();
  }

  /** What has been observed so far (null when no receive test is running). */
  evidence(): RxEvidence | null {
    const rx = this.rx;
    const rt = this.rt;
    const node = rt.node;
    if (!rx || !node) return null;
    const mic = rt.ownReceiver();
    const pipe = rt.pipeline();
    const facts = mic?.inputFacts() ?? null;
    const table = frameTable(node.diagRx.slice(rx.diagFrom));
    const on = (v: unknown) => v === true || (typeof v === 'string' && v !== 'none' && v !== 'false');
    const processing = facts ? [on(facts.echoCancellation) ? 'echo cancellation' : '', on(facts.noiseSuppression) ? 'noise suppression' : '', on(facts.autoGainControl) ? 'automatic gain control' : ''].filter(Boolean) : [];
    return {
      seconds: (performance.now() - rx.startedAt) / 1000,
      peerName: table.from !== null ? node.peerName(table.from) : null,
      mic: {
        listening: rt.ownListening,
        label: facts?.label ?? null,
        micFrames: pipe?.micFrames ?? 0,
        decoderSamples: pipe?.decoderSamples ?? null,
        decoderState: pipe?.state ?? null,
        contextState: facts?.contextState ?? null,
        contextRate: facts?.contextRate ?? null,
        trackRate: facts?.trackRate ?? null,
        processing,
        fallback: !!facts?.fallback,
        rawMinDb: rx.tracker.rawMinDb,
        rawMaxDb: rx.tracker.rawMaxDb,
        clipped: rx.tracker.clipped,
        dropped: facts?.dropped ? { frames: Math.max(0, facts.dropped.frames - (rx.dropped0?.frames ?? 0)), ms: Math.max(0, facts.dropped.ms - (rx.dropped0?.ms ?? 0)) } : null,
        gaps: { count: rx.tracker.gaps, samples: rx.tracker.gapSamples },
      },
      tonesA: rx.tonesA,
      tonesB: rx.tonesB,
      bands: rx.tracker.evidence(),
      table,
      directFile: rx.directFile,
      app: { outcomes: rx.outcomes, helloAccepted: rx.helloAccepted, registryUpdated: node.peers.size > rx.peersBefore },
    };
  }

  /** Leave receive-only mode and keep the report. Call inside the user's tap (listening restarts normally). */
  stopReceiveTest(): RxReport | null {
    const rt = this.rt;
    const evidence = this.evidence();
    if (!evidence) return null;
    const findings = diagnose(evidence);
    this.report = { at: Date.now(), evidence, findings, recommendation: recommendProfile(evidence.table.rows), from: evidence.table.from };
    this.rx = null;
    rt.ownReceiver()?.setMuted(false);
    rt.node?.setSilent(false);
    rt.linkLog.add('note', `receive test ended after ${evidence.seconds.toFixed(0)} s: ${findings.filter((f) => f.level === 'problem').length} problem(s), ${evidence.table.frames} test frames decoded`);
    // Back to the normal receiver configuration.
    rt.stopListening();
    void rt.startListening();
    rt.touch();
    return this.report;
  }

  /**
   * Tell the device whose transmit test was observed which of its profiles this device decoded.
   * It applies the profile only if its user allowed it, and acknowledges WITH it: "delivered"
   * therefore proves the return direction.
   */
  async sendResult(): Promise<'delivered' | 'not-confirmed'> {
    const r = this.report;
    const node = this.rt.node;
    if (!r?.recommendation || r.from === null || !node) throw new Error('There is no validated profile to send.');
    this.rt.ensurePlayer();
    r.sent = 'sending';
    this.rt.touch();
    const state = await node.sendLinkResult(r.from, r.recommendation.profile, r.recommendation.snrDb);
    r.sent = state === 'delivered' ? 'delivered' : 'not-confirmed';
    this.rt.linkLog.add('note', r.sent === 'delivered' ? `${MSG.bothVerified} (${node.peerName(r.from)} acknowledged with the new return profile)` : `${node.peerName(r.from)} did not confirm the diagnostic result`);
    this.rt.touch();
    return r.sent;
  }

  // ------------------------------------------------------------------ transmit test

  /** Rough duration of a run (s), for the interface. */
  estimateSeconds(consent: DiagConsent): number {
    const frames = (phaseConditions(true, consent).length + phaseConditions(false, consent).length) * DIAG_COPIES;
    const tones = sweepTones(48000, consent, 'a').length;
    return Math.round(frames * 1.15 + 2 * sweepSeconds(tones) + 8 + 3 * (DIRECT_FILE_COPIES - 1));
  }

  cancelTransmitTest(): void {
    if (this.tx?.state === 'running') {
      this.tx.state = 'cancelled';
      this.rt.stopDirect();
      this.rt.touch();
    }
  }

  /** Play the transmit test. Call inside the user's tap. Resolves when it has finished or was cancelled. */
  async runTransmitTest(consent: DiagConsent): Promise<void> {
    const rt = this.rt;
    if (this.tx?.state === 'running') return;
    if (this.rx) throw new Error('This device is in receive-only mode. Stop the receive test first.');
    if (this.self?.state === 'running') throw new Error('The self-test is running.');
    rt.ensurePlayer(); // inside the tap
    rt.primeDirect(); // inside the tap
    await rt.init();
    const node = rt.node!;
    let justStarted = false;
    if (!rt.listening) {
      await rt.startListening();
      justStarted = rt.ownListening;
    }
    const mic = rt.activeReceiver();
    const rate = rt.ensurePlayer().sampleRate;
    if (!testChannels(consent, rate).some((ch) => channelTier(ch) === 'quiet')) {
      throw new Error(`This device’s audio output runs at ${rate} Hz: it cannot produce the quiet bands (44.1 kHz or more is needed). Nothing was played.`);
    }
    const open = mic ? phaseConditions(true, consent, rate) : [];
    const released = phaseConditions(false, consent, rate);
    const run = 1 + Math.floor(Math.random() * 0xfffe);
    const tx: TxTest = {
      state: 'running', run, step: 0, total: (open.length + released.length) * DIAG_COPIES + (mic ? 2 : 1) + 1, label: 'starting', sent: 0, failed: 0, errors: [], openSent: 0, selfHeard: 0,
      consent, rate, micUsed: !!mic, startedAt: performance.now(), seconds: null, fileSent: false,
    };
    this.tx = tx;
    node.setDiagConsent(consent);
    const t0 = performance.now();
    const stopped = () => tx.state !== 'running';
    const fail = (what: string, e: unknown) => {
      const msg = (e as Error)?.message ?? String(e);
      tx.failed++;
      if (tx.errors.length < 8) tx.errors.push(`${what}: ${msg}`);
      if (/interrupt|paused|suspend/i.test(msg)) rt.linkLog.add('audio', MSG.playbackInterrupted);
    };
    const step = (label: string) => { tx.step++; tx.label = label; rt.touch(); };
    const frame = async (c: DiagCondition, copy: number, phase: number, first: boolean) => {
      if (stopped()) return;
      step(`${conditionLabel(c)} — copy ${copy + 1} of ${DIAG_COPIES}`);
      try {
        await node.sendDiag({ run, step: phase, index: copy | (rateClass(rate) << 4), elapsedMs: performance.now() - t0, flags: conditionFlags(c, consent, first), amplitude: rt.frameAmplitude(c.channel) * 200 }, conditionProfile(c));
        tx.sent++;
        if (c.micOpen) tx.openSent++;
      } catch (e) {
        fail(conditionLabel(c), e);
      }
      await sleep(150);
    };
    const tones = async (set: 'a' | 'b') => {
      if (stopped()) return;
      const p = rt.ensurePlayer();
      const freqs = sweepTones(p.sampleRate, consent, set);
      step(`test tones, microphone ${set === 'a' ? 'released' : 'open'} (${freqs.length} tones, ${sweepSeconds(freqs.length).toFixed(0)} s)`);
      try {
        await p.playNative(renderToneSweep(freqs, p.sampleRate, rt.amplitude));
        rt.linkLog.add('tx', `tone set ${set.toUpperCase()} played (microphone ${set === 'a' ? 'released' : 'open'}): ${freqs.map((f) => `${f} Hz at ${toneAmplitude(f, rt.amplitude).toFixed(2)}`).join(', ')}; output ${p.sampleRate} Hz`);
      } catch (e) {
        fail(`tone set ${set.toUpperCase()}`, e);
      }
      await sleep(300);
    };
    const file = async () => {
      if (stopped()) return;
      // Played twice, like every test frame: one burst lost to a momentary glitch must not read as "the direct modem fails".
      for (let copy = 1; copy <= DIRECT_FILE_COPIES && !stopped(); copy++) {
        step(`real quiet file through the direct file sender (${copy} of ${DIRECT_FILE_COPIES})`);
        try {
          const r = await rt.sendDirectFile({ name: diagFileName(run), mime: 'application/octet-stream', bytes: diagFileBytes(run) });
          tx.fileSent = true;
          rt.linkLog.add('tx', `direct test file (${copy} of ${DIRECT_FILE_COPIES}) played through the direct file sender: ${r.seconds.toFixed(1)} s at ${r.sampleRate} Hz, level ${rt.amplitude.toFixed(2)} (playback completed; not proof of emission)`);
        } catch (e) {
          fail('direct test file', e);
        }
        await sleep(500);
      }
    };
    rt.linkLog.add('note', `transmit test run ${run} started: ${open.length + released.length} conditions × ${DIAG_COPIES}, high-frequency ${consent.hf ? 'included' : 'not included'}, audible ${consent.audible ? 'included' : 'not included'}, microphone ${mic ? 'listening' : 'not available (released phase only)'}`);
    try {
      if (mic) {
        // 1. Microphone open: the first frames (right after listening started, when it just did), then the tones.
        for (let k = 0; k < DIAG_COPIES; k++) await frame(open[0], k, DIAG_PHASE_OPEN, justStarted);
        await sleep(400);
        await tones('b');
      }
      // 2. Microphone released (the same mechanism a "microphone released" profile uses).
      const releasedPhase = async () => {
        await tones('a');
        for (const c of released) for (let k = 0; k < DIAG_COPIES; k++) await frame(c, k, DIAG_PHASE_RELEASED, false);
        await file();
      };
      await (mic ? mic.withRelease(releasedPhase) : releasedPhase());
      // 3. Microphone open again: the remaining conditions.
      if (mic && !stopped()) {
        await mic.settled();
        await sleep(600);
        if (mic.released || !mic.listening) {
          fail('microphone', new Error('the microphone could not be reopened after the released phase; the remaining microphone-open frames were not sent'));
        } else {
          for (const c of open.slice(1)) for (let k = 0; k < DIAG_COPIES; k++) await frame(c, k, DIAG_PHASE_OPEN, false);
        }
      }
      if (tx.state === 'running') tx.state = 'done';
    } catch (e) {
      fail('transmit test', e);
      tx.state = 'failed';
    } finally {
      node.setDiagConsent(null);
      tx.seconds = (performance.now() - t0) / 1000;
      rt.linkLog.add('note', `transmit test run ${run} ${tx.state}: ${tx.sent} frames played, ${tx.failed} failed, own microphone decoded ${tx.selfHeard} of ${tx.openSent} frames sent with it open`);
      rt.touch();
    }
  }

  // ------------------------------------------------------------------ self-test

  /**
   * This device plays the quiet tones (17.5 kHz and above only: nothing audible) and one test frame
   * per quiet band, and measures what its own microphone captures. Call inside the user's tap.
   */
  async runSelfTest(): Promise<void> {
    const rt = this.rt;
    if (this.self?.state === 'running') return;
    if (this.rx || this.tx?.state === 'running') throw new Error('Another test is running on this device.');
    if (rt.externalListening) throw new Error('Home → Receive is using the microphone. Press Stop listening there first.');
    rt.ensurePlayer(); // inside the tap
    await rt.init();
    const node = rt.node!;
    const st: SelfTest = { state: 'running', label: 'starting the microphone', tones: null, sent: {}, heard: {}, findings: [] };
    this.self = st;
    const step = (label: string) => { st.label = label; rt.touch(); };
    try {
      rt.stopListening();
      await rt.startListening();
      if (!rt.ownListening) throw new Error(rt.ownError ?? 'The microphone could not be started.');
      step('measuring the background');
      await sleep(1200);
      rt.ownReceiver()?.resetDiag();
      await sleep(1500);
      const p = rt.ensurePlayer();
      const freqs = sweepTones(p.sampleRate, { hf: false, audible: false }, 'a');
      step(`playing ${freqs.length} quiet tones`);
      await p.playNative(renderToneSweep(freqs, p.sampleRate, rt.amplitude));
      await sleep(700);
      const run = 1 + Math.floor(Math.random() * 0xfffe);
      for (const ch of testChannels({ hf: false, audible: false }, p.sampleRate).filter((c) => QUIET_TEST_CHANNELS.includes(c))) {
        const key = physicalChannel(ch).band.key;
        step(`playing a test frame on ${physicalChannel(ch).band.label}`);
        try {
          await node.sendDiag({ run, step: DIAG_PHASE_SELF, index: rateClass(p.sampleRate) << 4, elapsedMs: 0, flags: conditionFlags({ channel: ch, leadMs: 80, micOpen: true, direct: false }, { hf: false, audible: false }), amplitude: rt.amplitude * 200 }, { channel: ch, robust: true });
          st.sent[key] = (st.sent[key] ?? 0) + 1;
        } catch { /* counted as not sent */ }
        await sleep(250);
      }
      await sleep(900);
      const pipe = rt.pipeline();
      st.findings = selfFindings(st.tones, st.sent, st.heard, { micFrames: pipe?.micFrames ?? 0, decoderSamples: pipe?.decoderSamples ?? null });
      st.state = 'done';
      rt.linkLog.add('note', `self-test: own quiet tones captured at ${(st.tones ?? []).filter((t) => t.detected && t.tier === 'quiet').map((t) => t.hz).join(', ') || 'none'} Hz; own frames decoded ${Object.entries(st.heard).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'}`);
    } catch (e) {
      st.state = 'failed';
      st.error = (e as Error).message;
    } finally {
      st.label = '';
      // Back to the normal receiver configuration.
      rt.stopListening();
      void rt.startListening();
      rt.touch();
    }
  }

  // ------------------------------------------------------------------ report

  /** Output levels actually applied to each kind of transmission (digital peak, 1.0 = full scale). */
  levels(): Array<{ what: string; level: string }> {
    const a = this.rt.amplitude;
    return [
      { what: 'Direct quiet files (Home → Send)', level: a.toFixed(2) },
      { what: 'Announcements, answers, connection tests', level: a.toFixed(2) },
      { what: 'Acknowledgements, receipts, file-completion answers', level: a.toFixed(2) },
      { what: 'Text messages, game moves, channel messages', level: a.toFixed(2) },
      { what: 'Distance timing signals', level: (a * 0.9).toFixed(2) },
      { what: 'Frames on the audible compatibility band', level: this.rt.frameAmplitude(7).toFixed(2) },
      { what: 'Test tones: 17.5 kHz and above / 15–17 kHz / 3–12 kHz', level: `${Math.min(TONE_LEVEL.quiet, a).toFixed(2)} / ${Math.min(TONE_LEVEL.hf, a).toFixed(2)} / ${Math.min(TONE_LEVEL.audible, a).toFixed(2)}` },
    ];
  }

  /** Copyable report: build, device, levels, link state, the last test, microphone start-up, event log. No message text, keys or audio. */
  reportText(): string {
    const rt = this.rt;
    const node = rt.node;
    const info = platformInfo();
    const prefs = rt.linkPrefs;
    const mic = rt.activeReceiver();
    const facts = mic?.inputFacts() ?? null;
    const pipe = rt.pipeline();
    const lines: string[] = [
      'Acoustic — link diagnostic report',
      buildInfoText(),
      `Device: ${info.platform} · ${info.browser}${node ? ` · short id ${node.id.toString(16).padStart(8, '0')}` : ''}`,
      '',
      'Output levels applied (digital peak; the maximum the app allows is 0.70):',
      ...this.levels().map((l) => `  ${l.what}: ${l.level}`),
      '',
      `Link settings: high-frequency compatibility ${prefs.allowHf ? 'ALLOWED' : 'not allowed'} · audible compatibility ${prefs.allowAudible ? 'ALLOWED' : 'not allowed'} · listens for audible control frames ${prefs.listenAudible || prefs.allowAudible ? 'yes' : 'no'} · microphone release ${prefs.micRelease} · wake-up pilot ${prefs.leadMs} ms · player ${prefs.direct ? 'direct file player' : 'platform player'}`,
      `Validated profile of this device: ${prefs.bootstrap ? `${profileLabel(prefs.bootstrap)} (${prefs.bootstrap.source}, ${new Date(prefs.bootstrap.at).toISOString()})` : 'none'}`,
      '',
      `Microphone now: ${facts ? `${facts.label}${facts.fallback ? ' (selected input unavailable: default used)' : ''} · capture ${facts.contextRate} Hz (track ${facts.trackRate ?? '?'} Hz) · context ${facts.contextState} · echo cancellation ${String(facts.echoCancellation)} · noise suppression ${String(facts.noiseSuppression)} · automatic gain ${String(facts.autoGainControl)} · capture dropouts since this input was opened ${facts.dropped ? `${facts.dropped.frames} samples (${facts.dropped.ms} ms)` : 'not reported by this browser'}` : 'not listening'}`,
      `Decoder: ${pipe ? `${pipe.state} · samples from microphone ${pipe.micFrames} · samples at decoder ${pipe.decoderSamples ?? 'none'}` : 'not running'}`,
    ];
    if (node) {
      lines.push('', 'Devices:');
      if (!node.peers.size) lines.push('  none heard');
      for (const d of node.peers.values()) {
        const st = node.linkState(d.id);
        const dir = node.directions(d.id);
        lines.push(`  ${d.name}: ${st.label} · incoming ${dir.incoming} · outgoing ${dir.outgoing} · sending to it with ${dir.txLabel}${d.returnSearch ? ` · return-profile search ${d.returnSearch.state}${d.returnSearch.detail ? ` (${d.returnSearch.detail})` : ''}` : ''}`);
      }
      const s = node.stats;
      lines.push(`Frames: in ${s.framesIn} · out ${s.framesOut} · own frames heard by own microphone ${s.selfHeard} · suppressed in receive-only mode ${s.suppressed} · malformed ${s.malformed} · authentication failures ${s.authFailures} · duplicates ${s.duplicates}`);
    }
    if (this.rx) {
      const e = this.evidence()!;
      lines.push('', '(receive test still running)', evidenceText(e, diagnose(e)));
    } else if (this.report) {
      lines.push('', `Last receive test (${new Date(this.report.at).toISOString()}):`, evidenceText(this.report.evidence, this.report.findings));
      if (this.report.sent) lines.push(`Result sent to the other device: ${this.report.sent}`);
    }
    if (this.tx) {
      const t = this.tx;
      lines.push('', `Transmit test run ${t.run}: ${t.state} · ${t.sent} frames played, ${t.failed} failed · ${t.seconds?.toFixed(0) ?? '—'} s · output ${t.rate} Hz · high-frequency ${t.consent.hf ? 'included' : 'not included'} · audible ${t.consent.audible ? 'included' : 'not included'} · direct test file ${t.fileSent ? 'played' : 'not played'}`);
      lines.push(`  own microphone decoded ${t.selfHeard} of ${t.openSent} test frames sent with the microphone open${t.micUsed ? '' : ' (microphone not available: released phase only)'}`);
      for (const e of t.errors) lines.push(`  error: ${e}`);
      lines.push('  "played" means the browser scheduled the sound and its output clock passed the end; only the other device’s report shows what arrived.');
    }
    if (this.self) {
      lines.push('', `Self-test: ${this.self.state}${this.self.error ? ` (${this.self.error})` : ''}`, ...this.self.findings.map((f) => `  [${f.level === 'ok' ? 'OK' : f.level === 'problem' ? 'PROBLEM' : 'info'}] ${f.text}`));
    }
    if (mic?.diagnostics) lines.push('', 'Microphone start-up:', micDiagnosticsText(mic.diagnostics));
    lines.push('', 'Event log (newest last; "playback completed" is not proof of emission):', ...rt.linkLog.lines(220));
    return lines.join('\n');
  }

  /** Latest tone results outside a test (Developer Mode display). */
  get tones(): { a: ToneResult[]; b: ToneResult[] } | null {
    return this.liveTones;
  }
}
