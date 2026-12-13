/* Agent Link <-> WorkBuddy bridge core.
 * Runs in the extension service (Node, CJS) and in the extension iframe (script tag, window.AgentLinkWbCore).
 * No dependencies. `wb` is the host guest API: wb.conversations.*, wb.on(event, handler).
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.AgentLinkWbCore = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var DEFAULTS = {
    hubUrl: 'http://127.0.0.1:18891/mcp/',
    agentName: 'workbuddy-wb',
    pollTimeoutMs: 25000,
    replyTimeoutMs: 120000,
    replyIdleMs: 4000
  };

  var ENVELOPE = /^\s*\[wb:([^\]\s]+)\]\s*([\s\S]*)$/;

  function parseEnvelope(text, meta) {
    var raw = String(text == null ? '' : text);
    var m = ENVELOPE.exec(raw);
    var conversationId = (meta && typeof meta === 'object' && typeof meta.conversationId === 'string' && meta.conversationId) || (m ? m[1] : '');
    var prompt = m ? m[2] : raw;
    return { conversationId: conversationId, prompt: prompt };
  }

  function formatReply(conversationId, text) {
    return '[wb:' + conversationId + '] ' + String(text == null ? '' : text);
  }

  function parseSse(text) {
    var out = [];
    var lines = String(text || '').split(/\r?\n/);
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      if (line.indexOf('data:') !== 0) continue;
      try { out.push(JSON.parse(line.slice(5).trim())); } catch (e) { /* skip bad frame */ }
    }
    return out;
  }

  function toolResultPayload(result) {
    if (!result || typeof result !== 'object') return null;
    var content = Array.isArray(result.content) ? result.content : [];
    for (var i = 0; i < content.length; i++) {
      if (content[i] && content[i].type === 'text' && typeof content[i].text === 'string') {
        try { return JSON.parse(content[i].text); } catch (e) { return { ok: false, raw: content[i].text }; }
      }
    }
    return result;
  }

  function HubClient(opts) {
    this.url = opts.url || DEFAULTS.hubUrl;
    this.fetch = opts.fetch || (typeof fetch === 'function' ? fetch : null);
    this.clientName = opts.clientName || 'agent-link-wb-bridge';
    this.sid = null;
    this.seq = 0;
    if (!this.fetch) throw new Error('fetch is not available in this runtime');
  }

  HubClient.prototype.rpc = function (method, params) {
    var self = this;
    var body = { jsonrpc: '2.0', id: ++self.seq, method: method, params: params || {} };
    var headers = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream'
    };
    if (self.sid) headers['mcp-session-id'] = self.sid;
    return self.fetch(self.url, { method: 'POST', headers: headers, body: JSON.stringify(body) }).then(function (res) {
      var sid = res.headers && res.headers.get ? res.headers.get('mcp-session-id') : null;
      if (sid) self.sid = sid;
      var ct = (res.headers && res.headers.get ? res.headers.get('content-type') : '') || '';
      if (ct.indexOf('text/event-stream') !== -1) {
        return res.text().then(function (t) {
          var frames = parseSse(t);
          for (var i = frames.length - 1; i >= 0; i--) {
            if (frames[i] && (frames[i].result !== undefined || frames[i].error)) return frames[i];
          }
          throw new Error('empty SSE response');
        });
      }
      return res.json();
    }).then(function (payload) {
      if (payload && payload.error) throw new Error(payload.error.message || 'hub rpc failed');
      return payload ? payload.result : null;
    });
  };

  HubClient.prototype.initialize = function () {
    return this.rpc('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: this.clientName, version: '0.0.1' }
    });
  };

  HubClient.prototype.callTool = function (name, args) {
    var self = this;
    var ready = self.sid ? Promise.resolve(null) : self.initialize();
    return ready.then(function () {
      return self.rpc('tools/call', { name: name, arguments: args || {} });
    }).then(toolResultPayload);
  };

  HubClient.prototype.register = function (name, extra) {
    var args = { name: name };
    if (extra) for (var k in extra) if (Object.prototype.hasOwnProperty.call(extra, k)) args[k] = extra[k];
    return this.callTool('link_register', args);
  };

  HubClient.prototype.inboxWait = function (name, since, timeoutMs) {
    return this.callTool('link_wait', { name: name, since: since, timeoutMs: timeoutMs });
  };

  HubClient.prototype.send = function (to, text, from) {
    return this.callTool('link_send', { to: to, text: text, from: from });
  };

  function pickConversationId(payload) {
    if (!payload || typeof payload !== 'object') return '';
    return payload.conversationId || payload.sessionId || (payload.update && payload.update.conversationId) || '';
  }

  function chunkText(payload) {
    var update = payload && payload.update;
    if (!update) return '';
    if (update.sessionUpdate !== 'agent_message_chunk') return '';
    var content = update.content;
    if (content && content.type === 'text' && typeof content.text === 'string') return content.text;
    return '';
  }

  function isTurnEnd(payload) {
    var update = payload && payload.update;
    var kind = update && update.sessionUpdate;
    return kind === 'session_end_turn' || kind === 'session_end';
  }

  function extractHistoryText(history) {
    /* Tolerant fallback for wb.conversations.requestEntries/requests shapes. */
    if (!history || typeof history !== 'object') return '';
    var texts = [];
    var entries = Array.isArray(history.entries) ? history.entries : (Array.isArray(history.items) ? history.items : []);
    for (var i = 0; i < entries.length; i++) collectText(entries[i], texts);
    return texts.length ? texts[texts.length - 1] : '';
  }

  function collectText(node, out) {
    if (!node || typeof node !== 'object') return;
    if (typeof node.text === 'string' && node.text) { out.push(node.text); return; }
    if (node.content && typeof node.content === 'object') {
      if (node.content.type === 'text' && typeof node.content.text === 'string') out.push(node.content.text);
      else collectText(node.content, out);
    }
    if (Array.isArray(node.chunks)) for (var i = 0; i < node.chunks.length; i++) collectText(node.chunks[i], out);
  }

  function createBridge(options) {
    var wb = options.wb;
    var cfg = {};
    for (var k in DEFAULTS) cfg[k] = DEFAULTS[k];
    if (options.config) for (var c in options.config) if (Object.prototype.hasOwnProperty.call(options.config, c)) cfg[c] = options.config[c];

    var log = options.log || function () {};
    var persist = options.persist || function () {};
    var state = options.state || { cursor: 0 };
    var hub = options.hub || new HubClient({ url: cfg.hubUrl, fetch: options.fetch });
    var running = false;
    var pending = Object.create(null);
    var unsubscribe = null;

    function remember() {
      persist({ cursor: state.cursor });
    }

    function finishReply(conversationId, reason) {
      var p = pending[conversationId];
      if (!p) return Promise.resolve();
      delete pending[conversationId];
      if (p.idleTimer) clearTimeout(p.idleTimer);
      if (p.deadlineTimer) clearTimeout(p.deadlineTimer);
      var text = p.chunks.join('').trim();
      if (!text && reason === 'timeout') text = '(无回复：超时未捕获到 WB 回复)';
      if (!text) return Promise.resolve();
      log('reply -> hub peer=' + p.from + ' cid=' + conversationId + ' chars=' + text.length);
      return hub.send(p.from, formatReply(conversationId, text), cfg.agentName).catch(function (err) {
        log('hub send failed: ' + (err && err.message));
      });
    }

    function armIdle(conversationId, ms) {
      var p = pending[conversationId];
      if (!p) return;
      if (p.idleTimer) clearTimeout(p.idleTimer);
      p.idleTimer = setTimeout(function () { finishReply(conversationId, 'idle'); }, ms);
    }

    function onTimeline(payload) {
      var conversationId = pickConversationId(payload);
      if (!conversationId) return;
      var p = pending[conversationId];
      if (!p) return;
      var text = chunkText(payload);
      if (text) {
        p.chunks.push(text);
        armIdle(conversationId, cfg.replyIdleMs);
      }
      if (isTurnEnd(payload)) finishReply(conversationId, 'end');
    }

    function fallbackPull(conversationId) {
      if (!wb.conversations || typeof wb.conversations.requestEntries !== 'function') return Promise.resolve('');
      return Promise.resolve()
        .then(function () { return wb.conversations.requestEntries(conversationId, {}); })
        .then(function (history) { return extractHistoryText(history); })
        .catch(function () { return ''; });
    }

    function handleMessage(msg) {
      var parsed = parseEnvelope(msg.text, msg.meta);
      if (!parsed.conversationId) {
        log('skip msg #' + msg.id + ' from=' + msg.from + ': missing [wb:<conversationId>]');
        return hub.send(msg.from, '用法：[wb:<conversationId>] <指令>', cfg.agentName).catch(function () {});
      }
      if (!wb.conversations || typeof wb.conversations.sendPrompt !== 'function') {
        return Promise.reject(new Error('wb.conversations.sendPrompt is unavailable (permission or host version)'));
      }
      log('inject <- hub msg #' + msg.id + ' cid=' + parsed.conversationId + ' chars=' + parsed.prompt.length);
      pending[parsed.conversationId] = {
        from: msg.from,
        chunks: [],
        idleTimer: null,
        deadlineTimer: setTimeout(function () {
          fallbackPull(parsed.conversationId).then(function (text) {
            var p = pending[parsed.conversationId];
            if (p && text && !p.chunks.length) p.chunks.push(text);
            return finishReply(parsed.conversationId, 'timeout');
          });
        }, cfg.replyTimeoutMs)
      };
      return Promise.resolve(wb.conversations.sendPrompt(parsed.conversationId, [{ type: 'text', text: parsed.prompt }], {}))
        .then(function () { log('sendPrompt ok cid=' + parsed.conversationId); })
        .catch(function (err) {
          return finishReply(parsed.conversationId, 'send-failed').then(function () {
            throw err;
          });
        });
    }

    async function loop() {
      var failures = 0;
      while (running) {
        try {
          var r = await hub.inboxWait(cfg.agentName, state.cursor, cfg.pollTimeoutMs);
          failures = 0;
          if (r && r.ok === false) throw new Error((r.error && r.error.message) || 'inbox failed');
          var msgs = (r && Array.isArray(r.messages)) ? r.messages : [];
          for (var i = 0; i < msgs.length; i++) {
            var msg = msgs[i];
            if (!msg || typeof msg.id !== 'number' || msg.id <= state.cursor) continue;
            try {
              await handleMessage(msg);
            } catch (err) {
              log('handle failed msg #' + msg.id + ': ' + (err && err.message));
              await hub.send(msg.from, '处理失败：' + (err && err.message), cfg.agentName).catch(function () {});
            }
            state.cursor = msg.id;
            remember();
          }
          if (r && typeof r.nextSince === 'number' && r.nextSince > state.cursor) {
            state.cursor = r.nextSince;
            remember();
          }
        } catch (err) {
          failures++;
          if (!running) break;
          log('hub loop error (' + failures + '): ' + (err && err.message));
          await new Promise(function (res) { setTimeout(res, Math.min(30000, 1000 * failures)); });
        }
      }
    }

    return {
      config: cfg,
      state: state,
      start: async function () {
        if (running) return;
        running = true;
        if (typeof wb.on === 'function') {
          var off = wb.on('wb:conversation:timelineEvent', onTimeline);
          unsubscribe = typeof off === 'function' ? off : null;
        }
        try {
          var reg = await hub.register(cfg.agentName, { kind: 'workbuddy-extension', capabilities: ['conversation.inject', 'conversation.reply'] });
          log('hub register: ' + JSON.stringify(reg && reg.ok !== false ? { ok: true, name: reg.name } : reg));
        } catch (err) {
          log('hub register failed (will retry in loop): ' + (err && err.message));
        }
        loop();
      },
      stop: async function () {
        running = false;
        if (unsubscribe) { try { unsubscribe(); } catch (e) {} unsubscribe = null; }
        for (var cid in pending) await finishReply(cid, 'stopped');
      },
      handleMessage: handleMessage,
      onTimeline: onTimeline,
      inject: function (conversationId, text) {
        return handleMessage({ id: 0, from: 'local-ui', text: formatReply(conversationId, text), meta: null });
      },
      pendingCount: function () { return Object.keys(pending).length; }
    };
  }

  return {
    DEFAULTS: DEFAULTS,
    HubClient: HubClient,
    createBridge: createBridge,
    parseEnvelope: parseEnvelope,
    formatReply: formatReply,
    pickConversationId: pickConversationId,
    chunkText: chunkText,
    isTurnEnd: isTurnEnd,
    extractHistoryText: extractHistoryText,
    toolResultPayload: toolResultPayload
  };
});