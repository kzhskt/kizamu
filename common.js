// 共通: ネットワーク設定とウォレット操作（鍵はページに渡らない。署名は常にウォレット側）
// 表示言語: アプリからの ?lang= を優先し、なければブラウザの言語。日本語以外は英語。
const LANG = (new URLSearchParams(location.search).get("lang") || navigator.language || "en").toLowerCase().startsWith("ja") ? "ja" : "en";
const L = (ja, en) => (LANG === "ja" ? ja : en);
const NETS = {
  sepolia: { name: L("Base Sepolia（テスト用）", "Base Sepolia (test)"), chainId: "0x14a34", chainName: "Base Sepolia Testnet", max: 24000, rpc: "https://sepolia.base.org", rpc2: "https://base-sepolia-rpc.publicnode.com",
    explorer: "https://sepolia.basescan.org", test: true, contract: "0xa5b4aec0fe7d72ce69b2b06e946c3ff960ed81c8",
    opensea: () => "" },  // OpenSeaは2025年7月にテストネット対応を終了
  base: { name: L("Base（本番）", "Base (real)"), chainId: "0x2105", chainName: "Base", max: 60000, rpc: "https://mainnet.base.org", rpc2: "https://base-rpc.publicnode.com",
    explorer: "https://basescan.org", test: false, contract: "",
    opensea: (a, i) => `https://opensea.io/assets/base/${a}/${i}` },
  local: { name: "ローカル開発", chainId: "0x7a69", chainName: "Local", max: 60000, rpc: "http://127.0.0.1:8545", explorer: "", test: true, contract: "",
    opensea: () => "" },
};
const qs = new URLSearchParams(location.search);
// local は開発用。公開サイトでは使わせない
const isDev = ["localhost", "127.0.0.1"].includes(location.hostname);
const netKey = Object.keys(NETS).includes(qs.get("net")) && (qs.get("net") !== "local" || isDev) ? qs.get("net") : "sepolia";
const NET = NETS[netKey];
if (netKey === "local" && /^0x[0-9a-fA-F]{40}$/.test(qs.get("c") || "")) NET.contract = qs.get("c");

const $ = (id) => document.getElementById(id);
const provider = () => (window.phantom && window.phantom.ethereum) || window.ethereum;
let account = null;

async function connectWallet() {
  const p = provider();
  if (!p) throw new Error(L("ウォレットが見つかりません。Phantomアプリの中のブラウザで開いてください。", "No wallet found. Open this page in the browser inside your wallet app (such as Phantom)."));
  const a = await p.request({ method: "eth_requestAccounts" });
  account = a[0];
  let added = false;
  try {
    await p.request({ method: "wallet_switchEthereumChain", params: [{ chainId: NET.chainId }] });
  } catch (e) {
    if (e.code === 4902 || /Unrecognized chain|not added/i.test(e.message || "")) {
      await p.request({ method: "wallet_addEthereumChain", params: [{ chainId: NET.chainId, chainName: NET.chainName,   // 公式の名前でないとMetaMaskが注意を出す
        rpcUrls: [NET.rpc], nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 },
        blockExplorerUrls: NET.explorer ? [NET.explorer] : [] }] });
      added = true;
    } else throw e;
  }
  if (added && p.isMetaMask) await regrant().catch((e) => { if (e.code === 4001) throw e; });
  // 切替が本当に効いたか確認（効いていないのに送信すると、意図しないネットワークに送ってしまう）
  const cid = await p.request({ method: "eth_chainId" });
  if (String(cid).toLowerCase() !== NET.chainId) {
    throw new Error(L(`ウォレットのネットワークが「${NET.name}」になっていません（現在: ${cid}）。ウォレット側でネットワークを切り替えてから、もう一度接続してください。`, `Your wallet is not on ${NET.name} (now: ${cid}). Switch the network in your wallet, then connect again.`));
  }
  return account;
}

// MetaMaskの不具合への対処（metamask-mobile #40127）: ページから追加したネットワークには
// アカウントの許可が付かず、送信前に -32602 で断られる。ネットワークを指定して許可を取り直す。
async function regrant() {
  const p = provider();
  await p.request({ method: "wallet_requestPermissions", params: [{ eth_accounts: {},
    "endowment:permitted-chains": { caveats: [{ type: "restrictNetworkSwitching", value: [NET.chainId] }] } }] });
  const a = await p.request({ method: "eth_accounts" });
  if (a && a[0]) account = a[0];
  const cid = await p.request({ method: "eth_chainId" });
  if (String(cid).toLowerCase() !== NET.chainId) await p.request({ method: "wallet_switchEthereumChain", params: [{ chainId: NET.chainId }] });
}
const lacksGrant = (e) => /must provide an? (permitted )?Ethereum address/i.test((e && e.message) || "") || (e && e.code === 4100);
// 送信する。許可がなくて断られたとき（＝何も送られていない）だけ、許可を取り直して1回だけやり直す
async function sendTx(tx, onRegrant) {
  const send = async () => { await assertChain(); return provider().request({ method: "eth_sendTransaction", params: [{ from: account, ...tx, ...(await gasFor(tx)) }] }); };
  try { return await send(); }
  catch (e) {
    if (!lacksGrant(e)) throw e;
    if (onRegrant) onRegrant();
    await regrant();
    return send();
  }
}

// 送信直前にも再確認する
async function assertChain() {
  const cid = await provider().request({ method: "eth_chainId" });
  if (String(cid).toLowerCase() !== NET.chainId) throw new Error(L(`ネットワークが「${NET.name}」ではありません。送信を中止しました。`, `The network is not ${NET.name}. Nothing was sent.`));
}

async function waitReceipt(h, onTick) {
  const p = provider();
  for (let i = 0; i < 150; i++) {
    const r = await p.request({ method: "eth_getTransactionReceipt", params: [h] }).catch(() => null);   // 一時的な通信エラーでは止めない
    if (r) return r;
    if (onTick) onTick(i);
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(L("確認に時間がかかっています。エクスプローラーで取引を確認してください。", "Confirmation is taking a while. Check the transaction in the explorer."));
}

// 読み取り専用の呼び出し。ウォレット経由がだめなら公開RPCで読む
async function readCall(data) {
  const params = [{ to: NET.contract, data }, "latest"];
  try { const r = await provider().request({ method: "eth_call", params }); if (r && r.length > 2) return r; } catch (e) {}
  const r = await fetch(NET.rpc, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params }) });
  const j = await r.json();
  if (!j.result || j.result.length <= 2) throw new Error("empty");
  return j.result;
}
// 保存されたSVGをブロックチェーンから読み出す。svgOf(uint256) = 0xe2ae5f13
async function readSvg(id) {
  for (let i = 0; i < 8; i++) {
    try {
      const h = (await readCall("0xe2ae5f13" + word(id))).slice(2);
      const n = parseInt(h.slice(64, 128), 16), b = new Uint8Array(n);
      for (let k = 0; k < n; k++) b[k] = parseInt(h.substr(128 + k * 2, 2), 16);
      return new TextDecoder().decode(b);
    } catch (e) { await new Promise((r) => setTimeout(r, 1500)); }   // 反映待ち
  }
  return null;
}

// 手紙を読む（ウォレット不要）。まだ無い番号なら null、通信できなければ例外。tokenURI(uint256) = 0xc87b56dd
async function readLetter(id) {
  let last, missing = 0;
  for (const url of [NET.rpc, NET.rpc2, NET.rpc, NET.rpc2].filter(Boolean)) {
    try {
      const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ to: NET.contract, data: "0xc87b56dd" + word(id) }, "latest"] }) });
      const j = await r.json();
      if (j.error && /revert|nonexistent/i.test(j.error.message || "")) {   // 載せた直後は反映が遅れることがあるので、少し待って確かめ直す
        if (++missing >= 3) return null;
        await new Promise((r) => setTimeout(r, 1800));
        continue;
      }
      const h = (j.result || "").slice(2), n = parseInt(h.slice(64, 128), 16);
      if (!n) throw new Error("empty");
      const uri = new TextDecoder().decode(Uint8Array.from({ length: n }, (_, k) => parseInt(h.substr(128 + k * 2, 2), 16)));
      const m = JSON.parse(b64urlToText(uri.split(",")[1]));
      if (!String(m.image).startsWith("data:image/svg+xml;base64,")) throw new Error("image");
      return { name: String(m.name || ""), image: m.image };
    } catch (e) { last = e; await new Promise((r) => setTimeout(r, 500)); }
  }
  if (!last) return null;
  throw last;
}
// 共有シート → だめならコピー → だめならURLを表示
async function shareLink(url, button, box) {
  if (navigator.share) { try { await navigator.share({ url }); return; } catch (e) { if (e.name === "AbortError") return; } }
  const label = button.textContent;
  try { await navigator.clipboard.writeText(url); button.textContent = L("リンクをコピーしました", "Link Copied"); setTimeout(() => { button.textContent = label; }, 2500); }
  catch (e) { box.textContent = url; box.hidden = false; }
}

const hex = (b) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
const word = (n) => BigInt(n).toString(16).padStart(64, "0");
const padTo32 = (b) => hex(b) + "00".repeat((32 - (b.length % 32)) % 32);
// mint(string,bytes) = 0x4737576e
function encodeMint(title, svg) {
  const t = new TextEncoder().encode(title), s = new TextEncoder().encode(svg);
  const tPart = word(t.length) + padTo32(t), sPart = word(s.length) + padTo32(s);
  return "0x4737576e" + word(64) + word(64 + tPart.length / 2) + tPart + sPart;
}
// アプリから渡される、圧縮したSVG（deflate-raw + base64url）を元に戻す
async function unpack(z) {
  const b = Uint8Array.from(atob(z.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
  return new Response(new Blob([b]).stream().pipeThrough(new DecompressionStream("deflate-raw"))).text();
}
// ウォレットは手数料の枠を多めに取るが、大きい手紙では1回の上限（約1,677万）を超えて断られるので、こちらで指定する
const TX_GAS_CAP = 16700000n;
async function gasFor(tx) {
  try {
    const g = BigInt(await provider().request({ method: "eth_estimateGas", params: [{ from: account, ...tx }] })), want = g * 115n / 100n;
    return { gas: "0x" + (want < TX_GAS_CAP ? want : g > TX_GAS_CAP ? g : TX_GAS_CAP).toString(16) };
  } catch (e) { return {}; }
}
function b64urlToText(d) {
  const b = atob(d.replace(/-/g, "+").replace(/_/g, "/"));
  return new TextDecoder().decode(Uint8Array.from(b, (c) => c.charCodeAt(0)));
}
function esc(s) { return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])); }
