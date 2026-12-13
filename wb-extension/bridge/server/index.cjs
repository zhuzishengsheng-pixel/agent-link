// Agent Link WB Bridge service entry (WorkBuddy extension fork service).
// Host contract: export activate(wb, hostServices). See fork-preload.cjs runExtensionService.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const core = require('../shared/core.js');

const HOME = path.join(os.homedir(), '.agent-link');
const CONFIG_PATH = path.join(HOME, 'wb-bridge-config.json');
const STATE_PATH = path.join(HOME, 'wb-bridge-state.json');
const LOG_PATH = path.join(HOME, 'log', 'wb-bridge.log');

function appendLog(line) {
  try {
    fs.mkdirSync(path.dirname(LOG_PATH), { recursive: true });
    fs.appendFileSync(LOG_PATH, new Date().toISOString() + ' ' + line + '\n');
  } catch (e) { /* logging must never break the bridge */ }
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return fallback; }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
}

function loadConfig() {
  const cfg = readJson(CONFIG_PATH, {});
  return {
    hubUrl: cfg.hubUrl || core.DEFAULTS.hubUrl,
    agentName: cfg.agentName || core.DEFAULTS.agentName,
    pollTimeoutMs: cfg.pollTimeoutMs || core.DEFAULTS.pollTimeoutMs,
    replyTimeoutMs: cfg.replyTimeoutMs || core.DEFAULTS.replyTimeoutMs,
    replyIdleMs: cfg.replyIdleMs || core.DEFAULTS.replyIdleMs
  };
}

exports.activate = async function activate(wb) {
  const config = loadConfig();
  const state = readJson(STATE_PATH, { cursor: 0 });
  if (typeof state.cursor !== 'number' || state.cursor < 0) state.cursor = 0;

  const bridge = core.createBridge({
    wb,
    config,
    state,
    log: appendLog,
    persist: function (s) { try { writeJson(STATE_PATH, s); } catch (e) {} }
  });

  appendLog('activate pid=' + process.pid + ' hub=' + config.hubUrl + ' agent=' + config.agentName + ' cursor=' + state.cursor);
  bridge.start();

  return {
    dispose: async function () {
      appendLog('dispose');
      await bridge.stop();
    }
  };
};