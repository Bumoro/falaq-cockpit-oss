'use strict';

// The projection provides a fresh context for each snapshot. Share expensive
// transcript discovery and parsing across its rows and fields only.
function createTranscriptReads({ knownTranscriptPaths, readTranscript, mediatedTurns, readCodexRollout, correlatedCodexRollout }) {
  function read(chat, session, context = {}) {
    if (chat.provider === 'codex') {
      // Both sources are internal: the session correlation and independently
      // selected rollout must agree before any content is released.
      const file = correlatedCodexRollout?.(chat);
      if (!file || session?.rolloutPath !== file) return null;
      context.codex ||= new Map();
      if (!context.codex.has(file)) context.codex.set(file, readCodexRollout?.(file, { alive: chat.alive !== false }));
      return context.codex.get(file);
    }
    const file = session?.transcriptPath || chat.transcriptPath;
    if (chat.mediated || !file) return null;
    // The final approval check must bypass both request and transcript caches.
    if (context.fresh) context = { fresh: true };
    context.paths ||= knownTranscriptPaths();
    if (!context.paths.has(file)) return null;
    context.transcripts ||= new Map();
    if (!context.transcripts.has(file)) context.transcripts.set(file, readTranscript(file, { fresh: context.fresh === true }));
    return context.transcripts.get(file);
  }
  return {
    pendingTool: (chat, session, context) => chat.provider === 'codex' ? null : read(chat, session, context)?.pending || null,
    readTurns: (chat, session, context) => chat.mediated ? mediatedTurns(chat.name) : read(chat, session, context)?.turns || [],
  };
}
module.exports = { createTranscriptReads };
