/**
 * 模板 program：在 site 出生点旁边放一个标记，走进去时提示到达次数。
 * 随 SDK 发布（`@tencent/viewer-sdk/program-templates/program.js`）。复制到自己的静态目录即可起步，
 * 场景 programs 条目写：
 *
 *   { trust: 'thirdparty', mainJS: '<你放的地址>/program.js' }
 *
 * 现成接口（`character` / `physics` / `zones` / `scene.addObject`）读写的是**关卡本地坐标**：
 * 宿主替你加减关卡位置，但**不管 rebase** —— 东西要跟着世界往回平移，就自己订阅
 * `host.sdk.world.onRebase` 按 `delta` 挪。
 *
 * 出生点按顺序取，取不到就退回「角色位置 +x 3 米」：
 * 1. `host.sdk.dataSource.getElements({ type: 'spawn' })` → 第一个有 `shape.transform.position` 的；
 * 2. `host.config.dataSource.elements` 里 `type === 'spawn'` 的要素（同一份数据，纯 JS 也能直接读）；
 * 3. 角色当前位置 +x 3 米。
 *
 * ## `dataSource` 结构（宿主放进 `host.config.dataSource`）
 * ```js
 * {
 *   info: { id: '站点 id（自动导出）', name: '显示名', description?, theme?, geo?, thumbnail?, topView? },
 *   elements: {
 *     'spawn-main': { type: 'spawn', shape: { type: 'point', transform: { position: [x, y, z] } } },
 *     'plaza-1':    { type: 'plaza', label: '中央广场',
 *                     shape: { type: 'box', width: 10, height: 2, depth: 10,
 *                              transform: { position: [x, y, z], rotation: [0, 0, 0], scale: [1, 1, 1] } } },
 *   },
 * }
 * ```
 * 每个要素：单个几何写在 `shape` 字段里（现阶段只有 `box` / `point`，写法与块清单里的 `shape`
 * 相同）+ 单值 `type` + 可选 `traits` / `label` / `description` / `parent` / `members` /
 * `properties`。`type` 支持上位词（查 `seat` 会拿到 `bench` / `chair`），扩展词写成 `<site>:xxx`。
 *
 * 坐标全是 **meta 坐标**：单场景 = 场景坐标；大世界 = 关卡本地坐标。
 *
 * @changelog
 * | 版本 | 变更说明 | 关联 |
 * | v1.0.0 | 角色初始位置附近标记、进入弹窗与完整清理 | REQ: program-minimal-template TECH: zones 公共接口与玩法生命周期 |
 * | v2.0.0 | 精简为模板 program：去掉探地选点、重试状态、rebase 修正与弹窗，只留一行状态文字 | REQ: program-minimal-template TECH: GLOSSARY「模板 program」 |
 * | v3.0.0 | 标记优先放在 `dataSource` 的 `spawn` 要素上（查询接口 → 直接读 `config.dataSource` → 角色位置兜底）；JSDoc 补 dataSource 结构与坐标口径 | REQ: .scratch/site-context/tasks/10 TECH: docs/adr/0003-program-coordinates-are-meta.md · docs/adr/0005-site-data-source-model.md |
 * | v3.1.0 | 撤销宿主 API 版本（ADR-0007）：JSDoc 删 `hostApi` 说明，改写成现状口径（现成接口换算关卡位置、不换算 rebase） | REQ: .scratch/remove-host-api/issues/01 TECH: docs/adr/0007-remove-host-api-version.md |
 * /@changelog
 * @author v_djlzhou
 */
/* global ProgramHost, exports */
(function () {
  const host = ProgramHost;
  const zoneName = `${host.id}:marker`;
  const markerText = '走到这里';
  let text = '正在等待角色…';
  let label = null;
  let visits = 0;
  let offUpdate = null;
  let offZone = null;

  function setText(value) {
    text = value;
    if (label) label.textContent = value;
  }

  /** 找 site 出生点（meta 坐标）：优先查询接口，其次直接读 config.dataSource */
  function findSpawn() {
    try {
      const found = host.sdk.dataSource?.getElements?.({ type: 'spawn' }) ?? [];
      for (const element of found) {
        const position = element?.shape?.transform?.position;
        if (position) return position;
      }
    } catch (error) {
      // 查询接口不可用（SDK 版本旧 / 当前 site 没数据）就走下面那条，不让模板崩
      console.warn('[template] 查 site 出生点失败，改读 config.dataSource：', error);
    }

    const elements = host.config?.dataSource?.elements;
    if (!elements || typeof elements !== 'object') return null;
    for (const element of Object.values(elements)) {
      const position = element?.type === 'spawn' ? element?.shape?.transform?.position : null;
      if (position) return position;
    }
    return null;
  }

  /** 放标记（同一时刻只放一次；放好后退订每帧尝试） */
  function placeMarker(position, hint) {
    const placed = host.sdk.zones.add(zoneName, {
      shape: { type: 'box', width: 1.6, height: 2, depth: 1.6, transform: { position } },
      label: { text: markerText },
    });
    if (!placed) return false;
    setText(hint);
    offUpdate?.();
    offUpdate = null;
    return true;
  }

  // 没有 site 数据时退回旧行为：角色异步加载，每帧尝试一次，放好标记后退订。
  // 放不下也不无限重试（最多 300 帧 ≈ 5 秒），免得 zones.add 一直失败把每帧任务留着。
  let characterAttempts = 0;
  function placeAtCharacter() {
    const p = host.sdk.character.getPosition();
    if (!p) return;
    if (placeMarker([p.x + 3, p.y, p.z], '去标记那里看看（site 没有出生点数据，放在角色旁边）')) return;
    characterAttempts += 1;
    if (characterAttempts < 300) return;
    setText('没能放下标记（zones.add 一直失败）');
    offUpdate?.();
    offUpdate = null;
  }

  exports.default = {
    init() {
      host.router.routes([{
        path: '/',
        component: {
          mount(root) {
            label = document.createElement('p');
            label.textContent = text;
            label.style.cssText = 'position:absolute;top:16px;left:50%;transform:translateX(-50%);margin:0;padding:8px 14px;border-radius:8px;background:#20252b;color:#fff;font:14px sans-serif;pointer-events:none;';
            root.appendChild(label);
          },
          onUnmount() {
            label?.remove();
            label = null;
          },
        },
      }]);
      offZone = host.sdk.zones.onEnterOrLeave((name, _zone, action) => {
        if (name !== zoneName) return;
        if (action === 'enter') setText(`你到了，第 ${(visits += 1)} 次`);
        else setText('离开了，再走回去试试');
      });

      const spawn = findSpawn();
      if (spawn) {
        // dataSource 里的坐标是 meta 坐标（大世界里就是关卡本地坐标），zones.add 直接吃。
        // 注意：rebase 后 zone 不会自己跟着平移，要跟就订阅 host.sdk.world.onRebase 重放一次。
        if (!placeMarker(spawn, '去标记那里看看（site 出生点）')) {
          // 标记没放成（极少见）也不留每帧任务
          console.warn('[template] site 出生点标记放置失败，跳过');
        }
        return;
      }
      offUpdate = host.sdk.scene.onUpdate(placeAtCharacter);
    },
    dispose() {
      offUpdate?.();
      offZone?.();
      host.sdk.zones.remove(zoneName);
      label?.remove();
      offUpdate = offZone = label = null;
    },
  };
})();
