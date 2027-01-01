import './index.css';

import { createScriptIdDiv, teleportStyle } from '@util/script';

/** 距右上角的位置: x = 距右边, y = 距上边 */
type FabPos = { x: number; y: number };

const POS_KEY = 'stfs:fabPos';
/** 默认/复位位置: 右上角 */
const DEFAULT_POS: FabPos = { x: 12, y: 12 };

const DRAG_THRESHOLD = 5;
/** 拖动中每隔多少毫秒才检测一次指针位置并移动 (不每帧写样式) */
const MOVE_INTERVAL = 16;
/** 一次检测周期内位移小于该值就不移动 (防抖动) */
const MOVE_MIN_DELTA = 1;
const FALLBACK_CLAMP_SIZE = 56; // 仅在元素未渲染时用来估算球尺寸

const PANEL_WIDTH = 340;
const VIEWPORT_PADDING = 8;
const PANEL_GAP = 10;

/** 配置快照与元数据所在的禁用预设条目 */
const DATA_ENTRY_NAME = '[悬浮球]开关数据（勿启用）';
const DATA_ENTRY_ID = 'stfs-switch-data';
const DATA_MARKER = /"stfs"\s*:\s*1\b/;

/** 这些事件发生在悬浮球上时不向酒馆页面冒泡, 避免触发酒馆/扩展的"点击外部关闭"等底层逻辑 */
const ISOLATED_EVENTS = [
  'pointerdown',
  'pointermove',
  'pointerup',
  'pointercancel',
  'mousedown',
  'mousemove',
  'mouseup',
  'touchstart',
  'touchmove',
  'touchend',
  'touchcancel',
  'click',
  'dblclick',
  'contextmenu',
] as const;

/** 面板内还要额外隔离键盘和滚轮事件 */
const PANEL_ISOLATED_EVENTS = [...ISOLATED_EVENTS, 'keydown', 'keyup', 'keypress', 'wheel'] as const;

/** 酒馆主文档/窗口: 脚本运行在 iframe 中, 界面要挂在酒馆主页面而非 iframe 自己的 document */
const hostWin: Window = window.parent ?? window;
const hostDoc: Document = hostWin.document;

const DataSchema = z.object({
  stfs: z.number().default(1),
  labels: z.record(z.string(), z.record(z.string(), z.string())).default({}),
  hidden: z.array(z.string()).default([]),
  profiles: z.record(z.string(), z.record(z.string(), z.union([z.boolean(), z.string(), z.null()]))).default({}),
});
type Data = z.infer<typeof DataSchema>;
type SnapshotValue = boolean | string | null;
type Snapshot = Record<string, SnapshotValue>;
type Param = { name: string; type: 'switch' | 'choice'; options: string[] };

function default_data(): Data {
  return DataSchema.parse({});
}

/** 把元素放到距右上角 (x, y) 的位置; 只写 right/top, 另一边清 auto, 避免 fixed 元素被拉宽 */
function placeAt(el: HTMLElement, x: number, y: number) {
  el.style.left = 'auto';
  el.style.bottom = 'auto';
  el.style.right = `${x}px`;
  el.style.top = `${y}px`;
}

/** 把球夹在视口内; 球尺寸用 offsetWidth/offsetHeight */
function clampFab(x: number, y: number, el: HTMLElement): FabPos {
  const w = el.offsetWidth || FALLBACK_CLAMP_SIZE;
  const h = el.offsetHeight || FALLBACK_CLAMP_SIZE;
  const maxX = Math.max(0, hostWin.innerWidth - w); // 距右边最大
  const maxY = Math.max(0, hostWin.innerHeight - h); // 距上边最大
  return {
    x: Math.min(Math.max(x, 0), maxX),
    y: Math.min(Math.max(y, 0), maxY),
  };
}

/** 是否完全在视口内 (超出则视为无效, 需要复位) */
function isInViewport(x: number, y: number, el: HTMLElement): boolean {
  const clamped = clampFab(x, y, el);
  return clamped.x === x && clamped.y === y;
}

function readPos(): FabPos | null {
  try {
    const raw = localStorage.getItem(POS_KEY);
    if (!raw) {
      return null;
    }
    const parsed = JSON.parse(raw) as Partial<FabPos>;
    if (typeof parsed?.x !== 'number' || typeof parsed?.y !== 'number') {
      return null;
    }
    if (!Number.isFinite(parsed.x) || !Number.isFinite(parsed.y)) {
      return null;
    }
    return { x: parsed.x, y: parsed.y };
  } catch {
    return null;
  }
}

function writePos(pos: FabPos) {
  try {
    localStorage.setItem(POS_KEY, JSON.stringify(pos));
  } catch {
    // 忽略 localStorage 写入失败 (隐私模式等)
  }
}

/** 优先严格 JSON, 失败则容忍注释/尾逗号/单引号等手改写法 */
function parse_json_loose(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return new Function(`"use strict";return (${text});`)();
  }
}

function is_data_prompt(prompt: PresetPrompt): boolean {
  return (
    prompt.id === DATA_ENTRY_ID ||
    prompt.name === DATA_ENTRY_NAME ||
    (typeof prompt.content === 'string' && DATA_MARKER.test(prompt.content))
  );
}

function find_data_prompt(preset: Preset): PresetPrompt | undefined {
  return (
    preset.prompts.find(prompt => prompt.id === DATA_ENTRY_ID || prompt.name === DATA_ENTRY_NAME) ??
    preset.prompts.find(prompt => typeof prompt.content === 'string' && DATA_MARKER.test(prompt.content))
  );
}

/**
 * 扫描预设里所有 getvar 调用并去重:
 * - 有引号字符串比较 (== 'yyy' / === 'yyy') → 选项, 选项即所有被比较的字符串
 * - 否则 → 开关
 */
function scan_params(preset: Preset): Param[] {
  const names: string[] = [];
  const seen = new Set<string>();
  const options = new Map<string, string[]>();

  const add_name = (name: string) => {
    if (seen.has(name)) {
      return;
    }
    seen.add(name);
    names.push(name);
  };
  const add_option = (name: string, value: string) => {
    if (value === '') {
      return;
    }
    add_name(name);
    const list = options.get(name) ?? [];
    if (!list.includes(value)) {
      list.push(value);
    }
    options.set(name, list);
  };

  const getvar_re = /getvar\(\s*(['"])([^'"]+)\1/g;
  const cmp_re = /getvar\(\s*(['"])([^'"]+)\1\s*(?:,\s*\{[^}]*\})?\s*\)\s*===?\s*(['"])([^'"]*)\3/g;
  const rev_cmp_re = /(['"])([^'"]*)\1\s*===?\s*getvar\(\s*(['"])([^'"]+)\3\s*(?:,\s*\{[^}]*\})?\s*\)/g;

  for (const prompt of preset.prompts) {
    const content = prompt.content;
    if (typeof content !== 'string' || is_data_prompt(prompt)) {
      continue;
    }
    for (const match of content.matchAll(getvar_re)) {
      add_name(match[2]);
    }
    for (const match of content.matchAll(cmp_re)) {
      add_option(match[2], match[4]);
    }
    for (const match of content.matchAll(rev_cmp_re)) {
      add_option(match[4], match[2]);
    }
  }

  return names.map(name => {
    const opts = options.get(name) ?? [];
    return opts.length > 0 ? { name, type: 'choice', options: opts } : { name, type: 'switch', options: [] };
  });
}

function normalize_value(param: Param, raw: unknown): SnapshotValue {
  if (param.type === 'switch') {
    return raw === true ? true : false;
  }
  if (typeof raw === 'string' && param.options.includes(raw)) {
    return raw;
  }
  return null;
}

function load_data(preset: Preset): { data: Data; error: string | null; enabled_warning: boolean } {
  const prompt = find_data_prompt(preset);
  if (!prompt || typeof prompt.content !== 'string' || prompt.content.trim() === '') {
    return { data: default_data(), error: null, enabled_warning: false };
  }
  try {
    const parsed = DataSchema.safeParse(parse_json_loose(prompt.content));
    if (!parsed.success) {
      return {
        data: default_data(),
        error: `数据条目解析失败: ${z.prettifyError(parsed.error)}`,
        enabled_warning: prompt.enabled,
      };
    }
    return { data: parsed.data, error: null, enabled_warning: prompt.enabled };
  } catch (error) {
    return { data: default_data(), error: `数据条目 JSON 解析失败: ${String(error)}`, enabled_warning: prompt.enabled };
  }
}

function initFloatingBall() {
  // 只挂一个根节点, 空壳不设定位/宽高; 幂等, 刷新不叠加
  if (hostDoc.getElementById('stfs-app')) {
    return;
  }
  const root = hostDoc.createElement('div');
  root.id = 'stfs-app';
  hostDoc.body.appendChild(root);

  const $ball = createScriptIdDiv()
    .addClass('stfs-ball')
    .attr('data-stfs-drag', '')
    .text('⚙')
    .attr('title', '拖动移动, 点击展开预设开关')
    .appendTo(root);

  const { destroy } = teleportStyle();

  // ====== 面板 DOM ======
  const $panel = createScriptIdDiv().addClass('stfs-panel').appendTo(root);
  $panel[0].hidden = true;

  const $head = $('<div>').addClass('stfs-panel-head').appendTo($panel);
  $('<span>').addClass('stfs-title').text('预设开关').appendTo($head);
  const $close = $('<button>').addClass('stfs-btn').attr({ type: 'button', title: '收起' }).text('×').appendTo($head);

  const $profile_row = $('<div>').addClass('stfs-row').appendTo($panel);
  const $profile_select = $('<select>').addClass('stfs-profile-select').appendTo($profile_row);
  const $apply = $('<button>').addClass('stfs-btn').attr('type', 'button').text('应用').appendTo($profile_row);
  const $delete = $('<button>')
    .addClass('stfs-btn stfs-danger')
    .attr('type', 'button')
    .text('删除')
    .appendTo($profile_row);

  const $save_row = $('<div>').addClass('stfs-row').appendTo($panel);
  const $profile_name = $('<input>')
    .addClass('stfs-profile-name')
    .attr({ type: 'text', placeholder: '新配置名' })
    .appendTo($save_row);
  const $save = $('<button>').addClass('stfs-btn').attr('type', 'button').text('保存当前').appendTo($save_row);

  const $params = $('<div>').addClass('stfs-params').appendTo($panel);

  const $foot = $('<div>').addClass('stfs-foot').appendTo($panel);
  const $status = $('<span>').addClass('stfs-status').appendTo($foot);
  const $rescan = $('<button>').addClass('stfs-btn').attr('type', 'button').text('重新扫描').appendTo($foot);

  /** 面板内的事件只停留在面板内, 不触发酒馆的全局监听 */
  const on_panel_event = (event: Event) => {
    event.stopPropagation();
  };
  for (const type of PANEL_ISOLATED_EVENTS) {
    $panel[0].addEventListener(type, on_panel_event);
  }

  // ====== 状态 ======
  let save_timer: number | null = null;

  // 球位置 (距右上角); 开启脚本时读一次
  let pos: FabPos = readPos() ?? DEFAULT_POS;

  const flush_pos_save = () => {
    writePos(pos);
  };
  const schedule_pos_save = () => {
    if (save_timer !== null) {
      return;
    }
    save_timer = hostWin.setTimeout(() => {
      save_timer = null;
      flush_pos_save();
    }, 200);
  };

  // 面板状态
  let panel_open = false;
  let params: Param[] = [];
  let values: Record<string, SnapshotValue> = {};
  let data: Data = default_data();
  let data_error: string | null = null;
  let preset_error: string | null = null;
  let preset_name = '';

  // 开启脚本时校验位置: 没保存过 / 解析失败 / 超出屏幕 → 复位到右上角
  if (!isInViewport(pos.x, pos.y, $ball[0])) {
    pos = { ...DEFAULT_POS };
    writePos(pos);
  }
  placeAt($ball[0], pos.x, pos.y);

  const clampToViewport = () => {
    pos = clampFab(pos.x, pos.y, $ball[0]);
  };

  // ====== 逻辑 ======
  const write_param_value = (name: string, value: SnapshotValue) => {
    try {
      updateVariablesWith(vars => {
        if (value === null) {
          delete vars[name];
        } else {
          vars[name] = value;
        }
        return vars;
      }, { type: 'global' });
      values[name] = value;
    } catch (error) {
      console.error('[stfs] 写入全局变量失败', error);
      toastr.error(`写入变量「${name}」失败`, '悬浮球开关');
    }
  };

  const read_values = () => {
    let vars: Record<string, any> = {};
    try {
      vars = getVariables({ type: 'global' });
    } catch (error) {
      console.error('[stfs] 读取全局变量失败', error);
    }
    values = {};
    for (const param of params) {
      values[param.name] = normalize_value(param, vars[param.name]);
    }
  };

  const write_data = async (next: Data) => {
    const content = JSON.stringify(
      { stfs: 1, labels: next.labels, hidden: next.hidden, profiles: next.profiles },
      null,
      2,
    );
    await updatePresetWith('in_use', preset => {
      const existing = find_data_prompt(preset);
      if (existing) {
        existing.content = content;
        existing.enabled = false;
      } else {
        const prompt: PresetPrompt = {
          id: DATA_ENTRY_ID,
          name: DATA_ENTRY_NAME,
          enabled: false,
          position: { type: 'relative' },
          role: 'system',
          content,
        };
        preset.prompts.push(prompt);
      }
      return preset;
    });
  };

  // ====== 渲染 ======
  const render_profiles = () => {
    const locked = Boolean(data_error || preset_error);
    const prev = $profile_select.val();
    $profile_select.empty();
    const names = Object.keys(data.profiles);
    if (names.length === 0) {
      $profile_select.append($('<option>').val('').text('（无配置）'));
      $profile_select.prop('disabled', true);
      $apply.prop('disabled', true);
      $delete.prop('disabled', true);
    } else {
      for (const name of names) {
        $profile_select.append($('<option>').val(name).text(name));
      }
      if (typeof prev === 'string' && names.includes(prev)) {
        $profile_select.val(prev);
      }
      $profile_select.prop('disabled', false);
      $apply.prop('disabled', locked);
      $delete.prop('disabled', locked);
    }
    $save.prop('disabled', locked || params.length === 0);
  };

  const render_params = () => {
    $params.empty();
    if (preset_error) {
      $params.append($('<div>').addClass('stfs-empty').text(preset_error));
      return;
    }
    if (params.length === 0) {
      $params.append(
        $('<div>').addClass('stfs-empty').text('当前预设里没有发现 getvar(...) 参数, 写一条 EJS 后点「重新扫描」'),
      );
      return;
    }

    for (const param of params) {
      const $item = $('<div>')
        .addClass('stfs-item')
        .attr('title', param.type === 'switch' ? `getvar('${param.name}')` : `getvar('${param.name}') == '...'`);

      if (param.type === 'switch') {
        const active = values[param.name] === true;
        $item.addClass('stfs-item-switch');
        $item.append($('<span>').addClass('stfs-name').text(param.name));
        $item.append(
          $('<button>')
            .addClass('stfs-toggle')
            .attr({ type: 'button', 'aria-pressed': String(active), title: active ? 'true' : 'false' })
            .text(active ? '✓' : '未开启')
            .on('click', () => {
              write_param_value(param.name, !active);
              render_params();
            }),
        );
      } else {
        const current = values[param.name];
        $item.append($('<span>').addClass('stfs-name').text(param.name));
        const $options = $('<div>').addClass('stfs-options');
        for (const option of param.options) {
          const label = data.labels[param.name]?.[option] ?? option;
          const active = current === option;
          $options.append(
            $('<button>')
              .addClass('stfs-opt')
              .toggleClass('stfs-opt-active', active)
              .attr({ type: 'button', 'aria-pressed': String(active), title: option })
              .text(label)
              .on('click', () => {
                write_param_value(param.name, option);
                render_params();
              }),
          );
        }
        $options.append(
          $('<button>')
            .addClass('stfs-opt stfs-opt-none')
            .toggleClass('stfs-opt-active', current === null)
            .attr({ type: 'button', 'aria-pressed': String(current === null), title: '不选' })
            .text('不选')
            .on('click', () => {
              write_param_value(param.name, null);
              render_params();
            }),
        );
        $item.append($options);
      }
      $params.append($item);
    }
  };

  const render_status = () => {
    $status.toggleClass('stfs-status-error', Boolean(preset_error || data_error));
    if (preset_error) {
      $status.text(preset_error);
      return;
    }
    if (data_error) {
      $status.text(data_error);
      return;
    }
    const parts = [preset_name ? `预设: ${preset_name}` : '', `参数 ${params.length} 个`].filter(Boolean);
    $status.text(parts.join(' · '));
  };

  const render_all = () => {
    render_profiles();
    render_params();
    render_status();
  };

  const load_all = () => {
    let preset: Preset | null = null;
    try {
      preset = getPreset('in_use');
      preset_error = null;
    } catch (error) {
      console.error('[stfs] 读取当前预设失败', error);
      preset_error = '读取当前预设失败 (当前可能不是对话补全模式)';
    }
    try {
      preset_name = getLoadedPresetName();
    } catch {
      preset_name = '';
    }

    if (!preset) {
      params = [];
      values = {};
      data = default_data();
      data_error = null;
      render_all();
      return;
    }

    const loaded = load_data(preset);
    data = loaded.data;
    data_error = loaded.error;
    if (loaded.enabled_warning) {
      toastr.warning(`预设条目「${DATA_ENTRY_NAME}」处于启用状态, 请禁用它以免发给 AI`, '悬浮球开关');
    }
    params = scan_params(preset).filter(param => !data.hidden.includes(param.name));
    read_values();
    render_all();
  };

  // ====== 面板开关与定位 ======
  const position_panel = () => {
    const panel_el = $panel[0];
    if (!panel_open) {
      return;
    }
    const rect = $ball[0].getBoundingClientRect();
    const width = Math.min(PANEL_WIDTH, hostWin.innerWidth - VIEWPORT_PADDING * 2);
    panel_el.style.width = `${width}px`;
    const height = panel_el.offsetHeight || 260;
    let left = rect.left - width - PANEL_GAP;
    if (left < VIEWPORT_PADDING) {
      left = rect.right + PANEL_GAP;
    }
    if (left + width > hostWin.innerWidth - VIEWPORT_PADDING) {
      left = Math.max(VIEWPORT_PADDING, hostWin.innerWidth - width - VIEWPORT_PADDING);
    }
    let top = rect.top;
    if (top + height > hostWin.innerHeight - VIEWPORT_PADDING) {
      top = Math.max(VIEWPORT_PADDING, hostWin.innerHeight - height - VIEWPORT_PADDING);
    }
    panel_el.style.left = `${left}px`;
    panel_el.style.top = `${top}px`;
  };

  const open_panel = () => {
    panel_open = true;
    $panel[0].hidden = false;
    load_all();
    position_panel();
  };
  const close_panel = () => {
    panel_open = false;
    $panel[0].hidden = true;
  };
  const toggle_panel = () => {
    if (panel_open) {
      close_panel();
    } else {
      open_panel();
    }
  };

  // ====== 配置快照操作 ======
  const save_profile = async () => {
    if (data_error || preset_error) {
      return;
    }
    const name = String($profile_name.val() ?? '').trim();
    if (!name) {
      toastr.warning('请输入配置名', '悬浮球开关');
      $profile_name.trigger('focus');
      return;
    }
    const snapshot: Snapshot = {};
    for (const param of params) {
      snapshot[param.name] = values[param.name] ?? (param.type === 'switch' ? false : null);
    }
    const prev = data;
    data = { ...data, profiles: { ...data.profiles, [name]: snapshot } };
    try {
      await write_data(data);
      $profile_name.val('');
      render_profiles();
      $profile_select.val(name);
      toastr.success(`已保存配置「${name}」`, '悬浮球开关');
    } catch (error) {
      console.error('[stfs] 写入预设数据条目失败', error);
      data = prev;
      render_profiles();
      toastr.error('保存配置失败', '悬浮球开关');
    }
  };

  const apply_profile = () => {
    if (data_error || preset_error) {
      return;
    }
    const name = String($profile_select.val() ?? '');
    const snapshot = name ? data.profiles[name] : undefined;
    if (!name || !snapshot) {
      toastr.warning('请选择要应用的配置', '悬浮球开关');
      return;
    }
    try {
      updateVariablesWith(vars => {
        for (const [key, value] of Object.entries(snapshot)) {
          if (value === null) {
            delete vars[key];
          } else {
            vars[key] = value;
          }
        }
        return vars;
      }, { type: 'global' });
    } catch (error) {
      console.error('[stfs] 应用配置失败', error);
      toastr.error(`应用配置「${name}」失败`, '悬浮球开关');
      return;
    }
    read_values();
    render_params();
    toastr.success(`已应用配置「${name}」`, '悬浮球开关');
  };

  const delete_profile = async () => {
    if (data_error || preset_error) {
      return;
    }
    const name = String($profile_select.val() ?? '');
    if (!name || !(name in data.profiles)) {
      return;
    }
    const prev = data;
    const profiles = { ...data.profiles };
    delete profiles[name];
    data = { ...data, profiles };
    try {
      await write_data(data);
      render_profiles();
      toastr.success(`已删除配置「${name}」`, '悬浮球开关');
    } catch (error) {
      console.error('[stfs] 删除配置失败', error);
      data = prev;
      render_profiles();
      toastr.error('删除配置失败', '悬浮球开关');
    }
  };

  $close.on('click', close_panel);
  $rescan.on('click', () => load_all());
  $apply.on('click', apply_profile);
  $delete.on('click', () => {
    void delete_profile();
  });
  $save.on('click', () => {
    void save_profile();
  });
  $profile_name.on('keydown', event => {
    if (event.key === 'Enter') {
      event.preventDefault();
      void save_profile();
    }
  });

  // ====== 预设切换时, 若面板打开则重新扫描 ======
  const on_preset_changed = () => {
    if (panel_open) {
      load_all();
    }
  };
  const preset_listeners = [
    eventOn(tavern_events.OAI_PRESET_CHANGED_AFTER, on_preset_changed),
    eventOn(tavern_events.PRESET_CHANGED, on_preset_changed),
  ];

  // ====== 拖拽: 整块拖, 靠位移阈值区分拖/点 ======
  let dragging = false;
  let pointerId = -1;
  /** 按下时的指针坐标: 用于判断是否超过"拖动阈值" (整个拖动过程不变) */
  let press_x = 0;
  let press_y = 0;
  /** 上一次 tick 时的指针坐标: 用于算本次 tick 的位移增量 */
  let last_x = 0;
  let last_y = 0;
  /** 最近一次 pointermove 的指针坐标; 定时器 tick 时才读取它做移动 */
  let pending_x = 0;
  let pending_y = 0;
  /** 已应用的位置 (left/top 像素) */
  let cur_left = 0;
  let cur_top = 0;
  /** 拖动中是否真的移动过 (没移动过就当作单击: 不移动、不存盘) */
  let drag_moved = false;
  let tick_timer: number | null = null;

  /** 每个检测周期: 位移过小就不移动, 否则写 left/top */
  const tick_drag = () => {
    const dx = pending_x - last_x;
    const dy = pending_y - last_y;
    // 位移过小: 不动
    if (Math.abs(dx) < MOVE_MIN_DELTA && Math.abs(dy) < MOVE_MIN_DELTA) {
      return;
    }
    const el = $ball[0];
    const max_left = Math.max(0, hostWin.innerWidth - el.offsetWidth);
    const max_top = Math.max(0, hostWin.innerHeight - el.offsetHeight);
    const left = _.clamp(cur_left + dx, 0, max_left);
    const top = _.clamp(cur_top + dy, 0, max_top);
    el.style.left = `${left}px`;
    el.style.top = `${top}px`;
    cur_left = left;
    cur_top = top;
    last_x = pending_x;
    last_y = pending_y;
    drag_moved = true;
  };

  const finish_drag = () => {
    if (!dragging) {
      return;
    }
    dragging = false;
    $ball.removeAttr('data-dragging');
    $ball[0].style.willChange = '';
    if (tick_timer !== null) {
      hostWin.clearInterval(tick_timer);
      tick_timer = null;
    }
    try {
      if ($ball[0].hasPointerCapture(pointerId)) {
        $ball[0].releasePointerCapture(pointerId);
      }
    } catch {
      // 指针已失效时忽略
    }

    // 松手前把最后一次未处理的指针位移补一 tick, 保证落点准确
    if (pending_x !== last_x || pending_y !== last_y) {
      tick_drag();
    }

    if (drag_moved) {
      // 用最后一次应用的 left/top 反推 {x, y} (距右边/距上边), 夹在视口内后落盘
      pos = clampFab(hostWin.innerWidth - cur_left - $ball[0].offsetWidth, cur_top, $ball[0]);
      placeAt($ball[0], pos.x, pos.y);
      if (save_timer !== null) {
        hostWin.clearTimeout(save_timer);
        save_timer = null;
      }
      flush_pos_save();
      if (panel_open) {
        position_panel();
      }
    } else {
      // 没移动过 (单击): 把锚定恢复回 right/top, 不存盘 (避免小数误差累积成漂移)
      placeAt($ball[0], pos.x, pos.y);
      toggle_panel();
    }
    pointerId = -1;
  };

  const on_pointer_down = (event: PointerEvent) => {
    // 已有拖拽进行中时忽略其它指针 (如多指触控的第二根手指)
    if (dragging || event.button !== 0) {
      return;
    }
    // 立即捕获指针 (等位移超阈值再捕获 = 拖快脱手)
    pointerId = event.pointerId;
    try {
      $ball[0].setPointerCapture(pointerId);
    } catch {
      // 指针已失效/无效 pointerId 时忽略, 仍然继续拖拽逻辑
    }
    dragging = true;
    drag_moved = false;
    press_x = event.clientX;
    press_y = event.clientY;
    last_x = event.clientX;
    last_y = event.clientY;
    pending_x = event.clientX;
    pending_y = event.clientY;

    // down 时把锚定从 right 切到 left/top; 用 {x,y} 直接算出 left/top, 不读 rect (无浮点反算)
    const el = $ball[0];
    cur_left = hostWin.innerWidth - pos.x - el.offsetWidth;
    cur_top = pos.y;
    el.style.right = 'auto';
    el.style.bottom = 'auto';
    el.style.left = `${cur_left}px`;
    el.style.top = `${cur_top}px`;
    $ball.attr('data-dragging', 'true');
    el.style.willChange = 'left, top';

    // 定时检测: 不每帧写样式, 每 MOVE_INTERVAL 才看一次最新指针位置
    if (tick_timer === null) {
      tick_timer = hostWin.setInterval(tick_drag, MOVE_INTERVAL);
    }
  };

  const on_pointer_move = (event: PointerEvent) => {
    if (!dragging || event.pointerId !== pointerId) {
      return;
    }
    const dx = event.clientX - press_x;
    const dy = event.clientY - press_y;
    if (Math.hypot(dx, dy) < DRAG_THRESHOLD) {
      // 未过阈值: 不算拖动, 不移动
      return;
    }
    // 只记最新指针位置, 不写样式; 由 tick_drag 按 MOVE_INTERVAL 统一处理
    pending_x = event.clientX;
    pending_y = event.clientY;
  };

  const on_pointer_up = (event: PointerEvent) => {
    // 只处理发起拖拽的那根指针
    if (event.pointerId !== pointerId) {
      return;
    }
    finish_drag();
  };

  /** 事件目标是否在悬浮球上 (跨 iframe 判断, 不用 instanceof 避免 realm 不一致) */
  const is_from_ball = (event: Event): boolean => {
    const target = event.target as Node | null;
    if (!target || typeof target.nodeType !== 'number') {
      return false;
    }
    return target === $ball[0] || $ball[0].contains(target);
  };

  /**
   * 在酒馆主窗口的捕获阶段拦截悬浮球相关事件, 阻止它们继续传播到 document/html/body,
   * 避免触发酒馆或扩展里"点击外部关闭"之类的底层逻辑 (例如扩展抽屉自动收起).
   * 由于事件在到达悬浮球自身前就被拦截, 拖拽逻辑也统一在这里分发.
   */
  const on_host_event = (event: Event) => {
    const pointer_event = event as PointerEvent;
    // 拖拽中的指针事件即使因指针捕获失败而落在别的元素上, 也应由悬浮球接管
    const is_own_drag_event =
      dragging &&
      pointer_event.pointerId === pointerId &&
      (event.type === 'pointermove' || event.type === 'pointerup' || event.type === 'pointercancel');

    if (!is_from_ball(event) && !is_own_drag_event) {
      return;
    }

    event.stopPropagation();

    switch (event.type) {
      case 'pointerdown':
        on_pointer_down(pointer_event);
        break;
      case 'pointermove':
        on_pointer_move(pointer_event);
        break;
      case 'pointerup':
      case 'pointercancel':
        on_pointer_up(pointer_event);
        break;
      case 'contextmenu':
        // 手机长按不弹出系统菜单, 电脑右键不弹出浏览器菜单
        event.preventDefault();
        break;
      default:
        break;
    }
  };

  for (const type of ISOLATED_EVENTS) {
    hostWin.addEventListener(type, on_host_event, true);
  }
  $ball[0].addEventListener('lostpointercapture', on_pointer_up);

  // ====== 落盘节流: 松手立即写 + 200ms setTimeout 兜底 + 页面隐藏/卸载补写 ======
  const on_before_unload = () => flush_pos_save();
  const on_visibility_change = () => {
    if (hostDoc.visibilityState === 'hidden') {
      flush_pos_save();
    }
  };
  hostWin.addEventListener('beforeunload', on_before_unload);
  hostDoc.addEventListener('visibilitychange', on_visibility_change);

  // ====== 窗口尺寸变化: 只做限位, 不监听换算 (距右边天然抗缩放) ======
  const on_resize = () => {
    if (dragging) {
      return;
    }
    clampToViewport();
    placeAt($ball[0], pos.x, pos.y);
    schedule_pos_save();
    if (panel_open) {
      position_panel();
    }
  };
  hostWin.addEventListener('resize', on_resize);

  // 首次渲染后再夹一次 (防窗口变小后球停在外面)
  hostWin.addEventListener('load', on_resize, { once: true });

  // ====== 卸载清理 ======
  $(window).on('pagehide', () => {
    for (const type of ISOLATED_EVENTS) {
      hostWin.removeEventListener(type, on_host_event, true);
    }
    for (const type of PANEL_ISOLATED_EVENTS) {
      $panel[0].removeEventListener(type, on_panel_event);
    }
    for (const listener of preset_listeners) {
      listener.stop();
    }
    $ball[0].removeEventListener('lostpointercapture', on_pointer_up);
    hostWin.removeEventListener('resize', on_resize);
    hostWin.removeEventListener('beforeunload', on_before_unload);
    hostDoc.removeEventListener('visibilitychange', on_visibility_change);
    if (tick_timer !== null) {
      hostWin.clearInterval(tick_timer);
      tick_timer = null;
    }
    if (save_timer !== null) {
      hostWin.clearTimeout(save_timer);
      save_timer = null;
    }
    root.remove();
    destroy();
  });
}

$(() => {
  errorCatched(initFloatingBall)();
});
