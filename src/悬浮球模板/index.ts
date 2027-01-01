import './index.css';

import { createScriptIdDiv, teleportStyle } from '@util/script';

/** 距右上角的位置: x = 距右边, y = 距上边 */
type FabPos = { x: number; y: number };

const POS_KEY = 'stbf:fabPos';
/** 默认/复位位置: 右上角 */
const DEFAULT_POS: FabPos = { x: 12, y: 12 };

const DRAG_THRESHOLD = 5;
/** 拖动中每隔多少毫秒才检测一次指针位置并移动 (不每帧写样式) */
const MOVE_INTERVAL = 16;
/** 一次检测周期内位移小于该值就不移动 (防抖动) */
const MOVE_MIN_DELTA = 1;
const FALLBACK_CLAMP_SIZE = 56; // 仅在元素未渲染时用来估算球尺寸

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

/** 酒馆主文档/窗口: 脚本运行在 iframe 中, 界面要挂在酒馆主页面而非 iframe 自己的 document */
const hostWin: Window = window.parent ?? window;
const hostDoc: Document = hostWin.document;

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

function initFloatingBall() {
  // 只挂一个根节点, 空壳不设定位/宽高; 幂等, 刷新不叠加
  if (hostDoc.getElementById('stbf-app')) {
    return;
  }
  const root = hostDoc.createElement('div');
  root.id = 'stbf-app';
  hostDoc.body.appendChild(root);

  const $ball = createScriptIdDiv()
    .addClass('stbf-ball')
    .attr('data-stbf-drag', '')
    .text('💬')
    .attr('title', '拖动移动')
    .appendTo(root);

  const { destroy } = teleportStyle();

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

  // 开启脚本时校验位置: 没保存过 / 解析失败 / 超出屏幕 → 复位到右上角
  if (!isInViewport(pos.x, pos.y, $ball[0])) {
    pos = { ...DEFAULT_POS };
    writePos(pos);
  }
  placeAt($ball[0], pos.x, pos.y);

  const clampToViewport = () => {
    pos = clampFab(pos.x, pos.y, $ball[0]);
  };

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
    } else {
      // 没移动过 (单击): 把锚定恢复回 right/top, 不存盘 (避免小数误差累积成漂移)
      placeAt($ball[0], pos.x, pos.y);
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
  };
  hostWin.addEventListener('resize', on_resize);

  // 首次渲染后再夹一次 (防窗口变小后球停在外面)
  hostWin.addEventListener('load', on_resize, { once: true });

  // ====== 卸载清理 ======
  $(window).on('pagehide', () => {
    for (const type of ISOLATED_EVENTS) {
      hostWin.removeEventListener(type, on_host_event, true);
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
    }
    root.remove();
    destroy();
  });
}

$(() => {
  errorCatched(initFloatingBall)();
});
