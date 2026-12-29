// 下载到真的写完为止。chrome.downloads.download 只等到「开始下载」，那时还不能删原件。
export async function downloadAndWait(options) {
  const done = new Map();
  let id = null;
  let settle;
  const finished = new Promise((r) => (settle = r));
  const onChanged = (d) => {
    const state = d.state?.current;
    if (state !== 'complete' && state !== 'interrupted') return;
    done.set(d.id, d);
    if (d.id === id) settle(d);
  };
  chrome.downloads.onChanged.addListener(onChanged);
  try {
    id = await chrome.downloads.download(options);
    if (done.has(id)) settle(done.get(id));
    const d = await finished;
    if (d.state.current === 'interrupted') throw new Error(`下载没完成（${d.error?.current || '中断'}）`);
  } finally {
    chrome.downloads.onChanged.removeListener(onChanged);
  }
}
