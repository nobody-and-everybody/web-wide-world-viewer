/**
 * data-echo：site 数据「透传到 program」验证用的小 program。
 *
 * 干三件事（都为了让人肉眼确认数据真的到了 program 手里，而不是只到宿主）：
 * 1. 打印 `host.config.dataSource`（宿主交给这个 program 的那份）的 info / 要素数；
 * 2. 调 `host.sdk.dataSource.getElements()` / `{ type }` / `{ trait }` 查询，把结果打出来；
 * 3. 在页面右上角贴一块浮层直接显示这些数字 + `onChange` 收到的块装卸事件。
 *
 * 用法：随本地开发源一起加载（`public/dev/program_source.json` 里的 `data-echo`）。
 * 验证完删掉即可，不属于仓库产物。
 */
/* global ProgramHost, exports */
(function () {
  const host = ProgramHost;
  const lines = [];
  let panel = null;

  function render() {
    if (!panel) {
      panel = document.createElement('pre');
      panel.id = 'data-echo';
      panel.style.cssText =
        'position:fixed;top:12px;right:12px;z-index:99999;max-width:46vw;max-height:60vh;overflow:auto;' +
        'margin:0;padding:10px 12px;border-radius:8px;background:rgba(10,14,20,.9);color:#9fe8b0;' +
        'font:12px/1.5 ui-monospace,Menlo,Consolas,monospace;white-space:pre-wrap;pointer-events:none;';
      document.body.appendChild(panel);
    }
    panel.textContent = lines.join('\n');
  }

  function add(line) {
    lines.push(line);
    render();
  }

  exports.default = {
    init() {
      const sdk = host.sdk;
      const dataSource = host.config && host.config.dataSource;

      add('== data-echo ==');
      add(`programId: ${host.id}`);
      add(`host.config.dataSource 存在: ${Boolean(dataSource)}`);

      if (!dataSource) {
        add('→ 宿主没有把 dataSource 放进 config（这个 site 没写数据 / 或还没加载完）');
        console.warn('[data-echo] 没有 config.dataSource');
        return;
      }

      const info = dataSource.info || {};
      const elements = dataSource.elements || {};
      add(`info.id: ${String(info.id)}`);
      add(`info.name: ${String(info.name)}`);
      add(`elements 条数: ${Object.keys(elements).length}`);
      add(`前 5 个 id: ${Object.keys(elements).slice(0, 5).join(', ')}`);

      try {
        const all = sdk.dataSource.getElements();
        const spawn = sdk.dataSource.getElements({ type: 'spawn' });
        const seats = sdk.dataSource.getElements({ type: 'seat' });
        const walkable = sdk.dataSource.getElements({ trait: 'walkable' });
        add(`getElements() = ${all.length}`);
        add(`getElements({type:'spawn'}) = ${spawn.length}`);
        add(`getElements({type:'seat'}) = ${seats.length}（上位词展开：bench/chair）`);
        add(`getElements({trait:'walkable'}) = ${walkable.length}`);
        if (spawn[0] && spawn[0].shape) {
          add(`spawn[0].shape.transform.position = ${JSON.stringify(spawn[0].shape.transform.position)}`);
        }
        add(`getElement('spawn-main') = ${sdk.dataSource.getElement('spawn-main') ? '命中' : 'undefined'}`);
      } catch (error) {
        add(`查询抛错：${error && error.message ? error.message : String(error)}`);
      }

      try {
        sdk.dataSource.onChange((change) => {
          add(`onChange: +[${change.added.join(',')}] -[${change.removed.join(',')}]`);
        });
        add('已订阅 onChange');
      } catch (error) {
        add(`onChange 订阅失败：${String(error)}`);
      }

      console.log('[data-echo] config.dataSource =', dataSource);
      render();
    },

    dispose() {
      panel?.remove();
      panel = null;
    },
  };
})();
