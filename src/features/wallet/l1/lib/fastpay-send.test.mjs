import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { transformWithOxc } from 'vite';
import { REACT, RUNTIME } from '../bridge/react-harness.mjs';

const source = new URL('../Send.jsx', import.meta.url);
const { code } = await transformWithOxc(await readFile(source, 'utf8'), 'Send.jsx', { jsx: { runtime: 'automatic' } });
const moduleUrl = body => 'data:text/javascript;base64,' + Buffer.from(body).toString('base64');
const imports = {
  react: moduleUrl(REACT),
  'react/jsx-runtime': moduleUrl(RUNTIME),
  'lucide-react': moduleUrl('export const ArrowDownToLine=1,ArrowUpRight=2,CircleCheck=3,TriangleAlert=4,Zap=5;'),
  './ui.jsx': moduleUrl('export const Amount=1,Badge=2,Card=3,CardHead=4,Details=5,Empty=6,IdChip=7,Mono=8,Notice=9,Spinner=10;'),
};
const { render, unmount } = await import(imports.react);
const { default: Send } = await import(moduleUrl(code.replace(/from ["']([^"']+)["']/g, (_, path) =>
  'from "' + (imports[path] || new URL(path, source).href) + '"')));
function elements(node) {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!node?.props) return [];
  return [node, ...elements(node.props.children)];
}
const settle = () => new Promise(resolve => setImmediate(resolve));
test('Send shows Final (certified), stalled recovery and Spendable only after verified apply', async t => {
  t.after(unmount);
  const txId = 'ab'.repeat(48);
  let complete, sends = 0, retries = 0;
  const applyCompletion = new Promise(resolve => { complete = resolve; });
  const client = {
    unlocked: true,
    pendingFastPayTransfers: async () => sends ? [{ txId, status: 'stalled' }] : [],
    getBalances: async () => ({ fastpayAtoms: 5000000n }),
    quoteFastPay: async () => ({ quorum: 5, minimum_fee: '1000' }),
    sendFastPay: async () => { sends++; return { txId, status: 'certified', applyCompletion }; },
    retryFastPayApply: async id => { assert.equal(id, txId); retries++; return { txId, status: 'applied' }; },
  };
  const screen = () => elements(render(Send, { client }));
  const heading = () => screen().find(el => el.type === 'h4')?.props.children;
  screen(); await settle();
  for (const [label, value] of [['Recipient pf address', 'pf' + 'a'.repeat(64)], ['PFT amount', '1']]) {
    screen().find(el => el.props['aria-label'] === label).props.onChange({ target: { value } });
  }
  screen().find(el => el.type === 'form').props.onSubmit({ preventDefault() {} });
  await settle();
  await screen().find(el => el.type === 'button' && el.props.children?.[0] === 'Confirm and send ').props.onClick();
  assert.equal(heading(), 'Final (certified)');
  complete({ txId, status: 'stalled' });
  await settle();
  assert.equal(heading(), 'Stalled apply recovery');
  unmount();
  screen(); await settle();
  assert.equal(heading(), 'Stalled apply recovery');
  await screen().find(el => el.type === 'button' && el.props.children === 'Retry apply').props.onClick();
  assert.equal(heading(), 'Spendable');
  assert.equal(sends, 1);
  assert.equal(retries, 1);
});
