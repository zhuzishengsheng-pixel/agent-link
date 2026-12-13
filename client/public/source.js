let sourcePromise = null;
let sourceResult = null;

function loadIdentitySource() {
  if (!sourcePromise) {
    sourcePromise = fetch('/identity-source.json', { cache: 'no-store' })
      .then((response) => {
        if (!response.ok) throw new Error('HTTP ' + response.status);
        return response.json();
      })
      .then((data) => {
        if (!data || data.schemaVersion !== 1 || !data.treeHome || !data.registry) {
          throw new Error('快照结构不完整');
        }
        sourceResult = { ok: true, data };
        return sourceResult;
      })
      .catch((error) => {
        sourceResult = { ok: false, error: String((error && error.message) || error) };
        return sourceResult;
      });
  }
  return sourcePromise;
}

function identitySourceState() {
  if (sourceResult) return sourceResult;
  return sourcePromise ? { ok: true, loading: true } : null;
}

function identitySourceData() {
  return sourceResult && sourceResult.ok ? sourceResult.data : null;
}

function snapshotMatches(tree) {
  const source = identitySourceData();
  const expected = source && source.treeHome && source.treeHome.tree;
  if (!tree || !expected) return false;
  return Number(tree.seq) === Number(expected.seq)
    && Number(tree.rev) === Number(expected.rev)
    && Array.isArray(tree.nodes)
    && tree.nodes.length === Number(expected.nodeCount);
}

function treeSourceView(tree, instance) {
  const loaded = identitySourceState();
  if (!loaded) return { ok: false, state: 'loading', text: 'TREE_HOME 来源：正在读取快照…' };
  if (loaded.loading) return { ok: false, state: 'loading', text: 'TREE_HOME 来源：正在读取快照…' };
  if (!loaded.ok) return { ok: false, state: 'error', text: 'TREE_HOME 来源读取失败：' + loaded.error };
  const source = loaded.data.treeHome;
  if (source.status !== 'ok' || !source.git || source.git.available !== true) {
    return { ok: false, state: 'error', text: 'TREE_HOME Git 来源失败：' + (source.status || '仓库不可读') };
  }
  if (instance && instance !== 'local' && instance !== '__all__') {
    return { ok: false, state: 'not-covered', text: 'TREE_HOME Git 来源：' + instance + ' 未纳入本机快照' };
  }
  const text = 'TREE_HOME@git ' + source.git.short + ' · ' + source.tree.nodeCount + ' 节点';
  if (tree && !snapshotMatches(tree)) {
    return {
      ok: false,
      state: 'stale',
      text: text + '（快照）',
      warning: 'TREE_HOME 快照可能过期：当前树 seq=' + tree.seq + ' rev=' + tree.rev + ' 节点=' + ((tree.nodes || []).length)
        + '；快照 seq=' + source.tree.seq + ' rev=' + source.tree.rev + ' 节点=' + source.tree.nodeCount + '。请重新生成来源快照。',
    };
  }
  if (!tree) {
    return { ok: true, state: 'snapshot-only', text: text + '（快照）', warning: '当前 local 树不可读；仅显示生成快照时的 Git 来源。' };
  }
  return { ok: true, state: 'current', text, path: source.path, head: source.git.head };
}

function contributionView(actor) {
  const source = identitySourceData();
  const found = source && source.treeHome && source.treeHome.tree && source.treeHome.tree.contributors;
  if (!actor || !found) return null;
  const key = Object.keys(found).find((name) => name.toLowerCase() === String(actor).toLowerCase());
  return key ? { actor: key, ...found[key] } : null;
}

function memberSessions() {
  const source = identitySourceData();
  return source && Array.isArray(source.registry.members) ? source.registry.members : [];
}

function membersForInstance(instance) {
  return memberSessions().filter((member) => member.instance === instance);
}

function machineIdentityFor(instance) {
  const source = identitySourceData();
  const identity = source && source.machineIdentity;
  if (!identity) return null;
  if (instance === identity.treeSource || instance === identity.instance) return identity;
  return null;
}

globalThis.AgentLinkSource = {
  loadIdentitySource,
  identitySourceState,
  identitySourceData,
  treeSourceView,
  contributionView,
  memberSessions,
  membersForInstance,
  machineIdentityFor,
};
