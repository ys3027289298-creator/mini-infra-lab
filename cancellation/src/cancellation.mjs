
// 取消传播：父节点取消要向下广播，已完成的不能取消
export function createNode(id, parent = null) {
  return { id, parent, children: [], cancelled: false, done: false };
}

export function attach(parent, child) {
  (parent.children ??= []).push(child);
  child.parent = parent;
  // 挂到已取消的父节点上要立即跟着取消，否则会漏
  if (parent.cancelled) cancel(child);
  return child;
}

export function cancel(node, visited = new Set()) {
  if (!node || visited.has(node.id)) return visited;
  visited.add(node.id);
  if (node.done) return visited;
  node.cancelled = true;
  for (const c of node.children ?? []) cancel(c, visited);
  return visited;
}

// 检查：执行到一半要能问一句是不是已经取消了，不能一路跑到底
export function check(node) {
  return node.cancelled ? { aborted: true, reason: "cancelled" } : { aborted: false };
}

// 清理：取消时要释放已占用资源，成功完成的路径也要清理
export function cleanup(node, resources) {
  return { released: resources.filter((r) => r.owner === node.id).length };
}
