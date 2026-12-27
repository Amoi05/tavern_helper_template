import './index.css';

import { createScriptIdDiv, teleportStyle } from '@util/script';

const BALL_SIZE = 56;
const EDGE_GAP = 24;
const DRAG_THRESHOLD = 4;

function initFloatingBall() {
  const $ball = createScriptIdDiv().addClass('stbf-ball').text('💬').attr('title', '点击回到顶部').appendTo('body');

  const { destroy } = teleportStyle();

  // 拖动 / 点击 状态
  let dragging = false;
  let moved = false;
  let start_x = 0;
  let start_y = 0;
  let origin_left = 0;
  let origin_top = 0;

  const apply_position = (left: number, top: number) => {
    const max_left = Math.max(0, window.innerWidth - BALL_SIZE);
    const max_top = Math.max(0, window.innerHeight - BALL_SIZE);
    $ball.css({
      left: _.clamp(left, 0, max_left) + 'px',
      top: _.clamp(top, 0, max_top) + 'px',
      right: 'auto',
      bottom: 'auto',
    });
  };

  const on_pointer_down = (event: JQuery.TriggeredEvent) => {
    if (event.button !== 0) {
      return;
    }
    const rect = $ball[0].getBoundingClientRect();
    dragging = true;
    moved = false;
    start_x = event.clientX;
    start_y = event.clientY;
    origin_left = rect.left;
    origin_top = rect.top;
    $ball.attr('data-dragging', 'true');

    $(window).on('pointermove.stbf-ball', on_pointer_move);
    $(window).on('pointerup.stbf-ball', on_pointer_up);
  };

  const on_pointer_move = (event: JQuery.TriggeredEvent) => {
    if (!dragging) {
      return;
    }
    const dx = event.clientX - start_x;
    const dy = event.clientY - start_y;
    if (!moved && Math.hypot(dx, dy) >= DRAG_THRESHOLD) {
      moved = true;
    }
    apply_position(origin_left + dx, origin_top + dy);
  };

  const on_pointer_up = () => {
    if (!dragging) {
      return;
    }
    dragging = false;
    $ball.removeAttr('data-dragging');
    $(window).off('pointermove.stbf-ball');
    $(window).off('pointerup.stbf-ball');

    // 未拖动则视为点击: 返回顶部
    if (!moved) {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  };

  $ball.on('pointerdown', on_pointer_down);

  // 窗口尺寸变化时, 防止悬浮球跑出可视区域
  const on_resize = () => {
    const rect = $ball[0].getBoundingClientRect();
    apply_position(rect.left, rect.top);
  };
  $(window).on('resize.stbf-ball', on_resize);

  // 卸载时清理
  $(window).on('pagehide', () => {
    $(window).off('.stbf-ball');
    $ball.remove();
    destroy();
  });
}

$(() => {
  errorCatched(initFloatingBall)();
});
