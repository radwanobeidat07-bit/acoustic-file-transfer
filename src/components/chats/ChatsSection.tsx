import { useEffect, useMemo, useRef, useState } from 'react';
import type { ChatMessage, Conversation, MsgState } from '../../platform/node';
import { MAX_TEXT_BYTES } from '../../platform/payloads';
import { timeLabel, usePlatform } from '../../platform/usePlatform';
import { formatBytes } from '../../utils/bytes';
import { IconAttach, IconBack, IconCheck, IconLock, IconOpen, IconSend } from '../shell/icons';
import { ListenControl } from '../shell/ListenControl';
import { ChannelsCard } from './ChannelsCard';

const STATE_LABEL: Record<MsgState, string> = {
  queued: 'Queued',
  transmitting: 'Sending…',
  sent: 'Sent acoustically',
  delivered: 'Delivered',
  unconfirmed: 'Delivery unconfirmed',
  failed: 'Failed',
  received: '',
};

function title(p: ReturnType<typeof usePlatform>, c: Conversation): string {
  if (c.kind === 'broadcast') return 'Everyone nearby';
  if (c.kind === 'room') return p.node?.rooms.get(c.room!)?.name ?? `Room ${c.room}`;
  return p.node?.peerName(c.peer!) ?? 'Device';
}

function subtitle(p: ReturnType<typeof usePlatform>, c: Conversation): { text: string; secure: boolean } {
  if (c.kind === 'broadcast') return { text: 'Open broadcast — anyone in range can read it. No delivery confirmation.', secure: false };
  if (c.kind === 'room') {
    const r = p.node?.rooms.get(c.room!);
    if (r?.key) return { text: 'Private room (experimental) — encrypted with a room key shared by its members; members are not told apart. No per-member confirmation.', secure: true };
    return { text: 'Room — not encrypted; anyone in range can read it. No per-member confirmation.', secure: false };
  }
  const secure = !!p.node?.canEncryptTo(c.peer!);
  return secure
    ? { text: 'End-to-end encrypted with this paired device. Delivery is confirmed by an authenticated reply.', secure: true }
    : { text: 'Not encrypted — pair the devices under Nearby → Pair a device to encrypt.', secure: false };
}

export function ChatsSection({ openConversation }: { openConversation?: string | null }) {
  const p = usePlatform();
  const node = p.node;
  const [active, setActive] = useState<string | null>(openConversation ?? null);
  const [showNew, setShowNew] = useState(false);
  useEffect(() => { if (openConversation) setActive(openConversation); }, [openConversation]);
  const convs = useMemo(() => {
    if (!node) return [];
    const list = [...node.conversations.values()].filter((c) => c.kind !== 'room' || node.rooms.get(c.room!)?.joined || c.messages.length);
    return list.sort((a, b) => (b.messages.at(-1)?.at ?? (b.kind === 'broadcast' ? 1 : 0)) - (a.messages.at(-1)?.at ?? (a.kind === 'broadcast' ? 1 : 0)));
  }, [node, p.snapshotVersion]);
  const current = active ? node?.conversations.get(active) ?? null : null;
  useEffect(() => { if (current && current.unread) node?.markRead(current.key); }, [current, current?.unread, node]);

  if (!node) return <div className="section-pad muted">Preparing messaging…</div>;
  const peers = [...node.peers.values()].sort((a, b) => b.lastSeen - a.lastSeen);

  return (
    <div className={`chats ${current ? 'has-thread' : ''}`}>
      <aside className="chat-list" aria-label="Conversations">
        <div className="chat-list-head">
          <h2>Messages</h2>
          <button type="button" onClick={() => setShowNew((v) => !v)} aria-expanded={showNew}>New</button>
        </div>
        {showNew && (
          <div className="new-chat">
            <p className="small muted">Devices this one has heard (find them under Nearby):</p>
            {peers.length === 0 && <p className="small">No nearby device heard yet.</p>}
            {peers.map((d) => (
              <button type="button" key={d.id} className="list-row" onClick={() => { const c = node.directConversation(d.id); setActive(c.key); setShowNew(false); }}>
                <span className="row-title">{d.name}</span>
                {p.trustedShortIds().has(d.id) && <span className="tag">Paired</span>}
              </button>
            ))}
          </div>
        )}
        <ul className="conv-items">
          {convs.map((c) => {
            const last = c.messages.at(-1);
            return (
              <li key={c.key}>
                <button type="button" className={`conv-item ${active === c.key ? 'active' : ''}`} onClick={() => setActive(c.key)}>
                  <span className="conv-title">
                    {title(p, c)}
                    {c.kind === 'direct' && node.canEncryptTo(c.peer!) && <IconLock size={14} label="encrypted" />}
                  </span>
                  <span className="conv-last">{last ? (last.note ?? last.text).slice(0, 60) : c.kind === 'broadcast' ? 'Messages to every listening device' : 'No messages yet'}</span>
                  {c.unread > 0 && <span className="badge" aria-label={`${c.unread} unread`}>{c.unread}</span>}
                </button>
              </li>
            );
          })}
        </ul>
        <ChannelsCard onOpen={setActive} />
        <div className="chat-list-foot"><ListenControl compact /></div>
      </aside>
      {current ? <Thread key={current.key} conv={current} onBack={() => setActive(null)} /> : (
        <section className="thread empty">
          <p className="muted">Choose a conversation. Messages travel as quiet sound; both devices need this app open and listening.</p>
        </section>
      )}
    </div>
  );
}

function Thread({ conv, onBack }: { conv: Conversation; onBack: () => void }) {
  const p = usePlatform();
  const node = p.node!;
  const [text, setText] = useState('');
  const [replyTo, setReplyTo] = useState<ChatMessage | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sendingFile, setSendingFile] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const bytes = new TextEncoder().encode(text).length;
  const sub = subtitle(p, conv);
  useEffect(() => { endRef.current?.scrollIntoView({ block: 'end' }); }, [conv.messages.length]);

  const send = () => {
    const t = text.trim();
    if (!t || bytes > MAX_TEXT_BYTES) return;
    p.ensurePlayer(); // inside the tap (iOS)
    setError(null);
    const to = conv.kind === 'direct' ? conv.peer! : conv.kind === 'room' ? { room: conv.room! } : 'all';
    node.sendText(to, t, { replyTo: replyTo?.id }).catch((e) => setError((e as Error).message));
    setText('');
    setReplyTo(null);
  };

  const attach = async (f: File | undefined) => {
    if (!f) return;
    p.ensurePlayer();
    setSendingFile(true);
    setError(null);
    try {
      const bytesOf = new Uint8Array(await f.arrayBuffer());
      node.addNote(conv.key, `Sending file ${f.name} (${formatBytes(f.size)}) as a one-way quiet broadcast…`, true);
      const r = await p.sendFileOneWay({ name: f.name, mime: f.type || 'application/octet-stream', bytes: bytesOf });
      node.addNote(conv.key, `File ${f.name} sent acoustically (${r.seconds.toFixed(1)} s). Listening devices verify it and show it under Received files; there is no delivery confirmation for attachments.`, true);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSendingFile(false);
      if (fileInput.current) fileInput.current.value = '';
    }
  };

  const byId = new Map(conv.messages.map((m) => [`${m.from}:${m.id}`, m]));
  return (
    <section className="thread" aria-label={`Conversation with ${title(p, conv)}`}>
      <header className="thread-head">
        <button type="button" className="icon-button back" onClick={onBack} aria-label="Back to conversations"><IconBack /></button>
        <div className="grow">
          <h2>{title(p, conv)}</h2>
          <p className={`small ${sub.secure ? 'ok-text' : 'muted'}`}>{sub.secure ? <IconLock size={13} /> : <IconOpen size={13} />} {sub.text}</p>
        </div>
      </header>
      <div className="messages" role="log" aria-live="polite">
        {conv.messages.length === 0 && <p className="muted small center">No messages yet.</p>}
        {conv.messages.map((m) => {
          if (m.note) return <div key={m.key} className={`note-row ${m.outgoing ? 'out' : ''}`}>{m.note}</div>;
          const quoted = m.replyTo ? byId.get(`${m.outgoing ? m.to : m.from}:${m.replyTo}`) ?? byId.get(`${node.id}:${m.replyTo}`) : undefined;
          return (
            <div key={m.key} className={`msg ${m.outgoing ? 'out' : 'in'}`}>
              {!m.outgoing && conv.kind !== 'direct' && <div className="msg-from">{node.peerName(m.from)}</div>}
              {quoted && <div className="msg-quote">{quoted.text.slice(0, 80)}</div>}
              <div className="msg-text" dir="auto">{m.text}</div>
              <div className="msg-meta">
                <span>{timeLabel(m.at)}</span>
                {m.secure && <span className="meta-lock"><IconLock size={12} label="encrypted" /></span>}
                {m.relayed && <span>via relay</span>}
                {m.outgoing && <span className={`msg-state state-${m.state}`}>{m.state === 'delivered' && <IconCheck size={12} />}{STATE_LABEL[m.state]}{m.read ? ' · read' : ''}</span>}
                <span className="msg-actions">
                  {m.outgoing && (m.state === 'unconfirmed' || m.state === 'failed') && conv.kind === 'direct' && (
                    <button type="button" className="link" title="Send again; if it already arrived, the other device only confirms it (no duplicate)" onClick={() => { p.ensurePlayer(); void node.retryMessage(m.key).catch((e: Error) => setError(e.message)); }}>Send again</button>
                  )}
                  <button type="button" className="link" onClick={() => setReplyTo(m)}>Reply</button>
                  <button type="button" className="link" onClick={() => void navigator.clipboard?.writeText(m.text)}>Copy</button>
                  <button type="button" className="link" onClick={() => node.deleteMessage(conv.key, m.key)}>Delete</button>
                </span>
              </div>
            </div>
          );
        })}
        <div ref={endRef} />
      </div>
      <footer className="composer">
        {replyTo && (
          <div className="replying">
            Replying to: <span dir="auto">{replyTo.text.slice(0, 60)}</span>
            <button type="button" className="link" onClick={() => setReplyTo(null)}>Cancel</button>
          </div>
        )}
        {error && <p className="error-text small" role="alert">{error}</p>}
        <div className="composer-row">
          <input ref={fileInput} type="file" hidden onChange={(e) => void attach(e.target.files?.[0])} />
          <button type="button" className="icon-button" onClick={() => fileInput.current?.click()} disabled={sendingFile || conv.kind === 'room'} aria-label="Attach a file" title={conv.kind === 'room' ? 'Attachments go to everyone; use Everyone nearby' : 'Attach a file (sent as a one-way quiet broadcast)'}><IconAttach /></button>
          <textarea
            value={text}
            dir="auto"
            rows={1}
            placeholder={conv.kind === 'direct' ? 'Message' : 'Message everyone in range'}
            aria-label="Message text"
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(); } }}
          />
          <button type="button" className="primary icon-button" onClick={send} disabled={!text.trim() || bytes > MAX_TEXT_BYTES} aria-label="Send message"><IconSend /></button>
        </div>
        <div className="composer-foot small muted">
          <span>{bytes > 200 ? `${bytes} / ${MAX_TEXT_BYTES} bytes` : ''}</span>
          <ListenControl compact />
        </div>
      </footer>
    </section>
  );
}
