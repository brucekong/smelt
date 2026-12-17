//! 窗口级触摸板双指横滑 / 鼠标侧键历史导航与边缘浮标（宿主只提供手势识别与浮标能力，
//! 历史栈与切会话逻辑归插件响应 `HostEvent::Navigate`）。

use std::f32::consts::{FRAC_PI_2, TAU};
use std::time::Instant;

use gpui::{
    App, Context, Global, IntoElement, MouseButton, MouseDownEvent, NavigationDirection,
    ParentElement, PathBuilder, Rgba, ScrollDelta, ScrollEvent, Styled, TouchPhase, Window, canvas,
    div, point, px, rgb,
};
use smelt_plugin_api::{HostEvent, NavigateDirection};
use smelt_ui::{kit::elevation, ui_theme};

const AXIS_LOCK_DISTANCE_PX: f32 = 6.0;
const SWIPE_THRESHOLD_PX: f32 = 84.0;
const INDICATOR_BASE_SIZE_PX: f32 = 44.0;
const INDICATOR_REST_OFFSET_PX: f32 = -58.0;
const INDICATOR_MAX_OFFSET_PX: f32 = 10.0;
const THRESHOLD_ANIM_SECS: f32 = 0.22;
const REBOUND_ANIM_SECS: f32 = 0.18;
const COMMIT_ANIM_SECS: f32 = 0.17;

/// 插件上报的当前窗口是否允许后退 / 前进。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct NavigationAvailability {
    pub can_back: bool,
    pub can_forward: bool,
}

impl Global for NavigationAvailability {}

impl NavigationAvailability {
    pub(crate) fn current(cx: &App) -> Self {
        cx.try_global::<Self>().copied().unwrap_or_default()
    }

    pub(crate) fn allows(self, direction: NavigateDirection) -> bool {
        match direction {
            NavigateDirection::Back => self.can_back,
            NavigateDirection::Forward => self.can_forward,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum SwipeAxis {
    Horizontal,
    Vertical,
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub(crate) struct SwipeOutcome {
    pub redraw: bool,
    pub stop_propagation: bool,
    pub trigger: Option<NavigateDirection>,
}

#[derive(Clone, Copy, Debug)]
struct ThresholdAnim {
    started_at: Instant,
    ready: bool,
}

#[derive(Clone, Copy, Debug)]
enum DismissKind {
    Rebound,
    Commit,
}

#[derive(Clone, Copy, Debug)]
struct DismissAnim {
    direction: NavigateDirection,
    kind: DismissKind,
    started_at: Instant,
    start_offset: f32,
    start_scale: f32,
    start_ready_t: f32,
    start_arc: f32,
}

/// 跟踪单次双指横向滑动手势的进度、阻尼与松手动画。
#[derive(Debug, Default)]
pub(crate) struct SwipeNavState {
    active: bool,
    axis: Option<SwipeAxis>,
    accum_x: f32,
    accum_y: f32,
    direction: Option<NavigateDirection>,
    /// 0.0..=1.0 线性进度（>= 1.0 可触发，超过 1.0 带橡胶阻尼过冲）。
    progress: f32,
    ready: bool,
    threshold_anim: Option<ThresholdAnim>,
    dismiss: Option<DismissAnim>,
}

impl SwipeNavState {
    pub(crate) fn clear(&mut self) -> bool {
        let had_visual =
            (self.direction.is_some() && self.progress > 0.0) || self.dismiss.is_some();
        self.active = false;
        self.axis = None;
        self.accum_x = 0.0;
        self.accum_y = 0.0;
        self.direction = None;
        self.progress = 0.0;
        self.ready = false;
        self.threshold_anim = None;
        self.dismiss = None;
        had_visual
    }

    /// 触发鼠标侧键导航时，播一段轻快的边缘确认动画。
    pub(crate) fn trigger_pulse(&mut self, direction: NavigateDirection) {
        self.active = false;
        self.axis = None;
        self.accum_x = 0.0;
        self.accum_y = 0.0;
        self.direction = None;
        self.progress = 0.0;
        self.ready = false;
        self.threshold_anim = None;
        self.dismiss = Some(DismissAnim {
            direction,
            kind: DismissKind::Commit,
            started_at: Instant::now(),
            start_offset: INDICATOR_MAX_OFFSET_PX - 4.0,
            start_scale: 0.96,
            start_ready_t: 1.0,
            start_arc: 1.0,
        });
    }

    pub(crate) fn handle_scroll(
        &mut self,
        ev: &ScrollEvent,
        availability: NavigationAvailability,
    ) -> SwipeOutcome {
        let ScrollDelta::Pixels(delta) = ev.delta else {
            return SwipeOutcome::default();
        };
        let dx = f32::from(delta.x);
        let dy = f32::from(delta.y);

        match ev.touch_phase {
            TouchPhase::Started => {
                let redraw = self.clear();
                self.active = true;
                SwipeOutcome {
                    redraw,
                    ..SwipeOutcome::default()
                }
            }
            TouchPhase::Moved => {
                // 只响应 Started 之后的手指滑动，忽略 macOS 抬手后的惯性（phase=None 映射为 Moved）。
                if !self.active {
                    return SwipeOutcome::default();
                }
                self.accum_x += dx;
                self.accum_y += dy;

                if self.axis.is_none() {
                    let total = self.accum_x.abs() + self.accum_y.abs();
                    if total >= AXIS_LOCK_DISTANCE_PX {
                        self.axis = if self.accum_y.abs() * 1.15 > self.accum_x.abs() {
                            Some(SwipeAxis::Vertical)
                        } else {
                            Some(SwipeAxis::Horizontal)
                        };
                    } else if self.accum_y.abs() > self.accum_x.abs() * 1.35 {
                        self.axis = Some(SwipeAxis::Vertical);
                    } else {
                        // 首 6px 内若偏横向，先拦住避免底下的会话列表 `<Scroll>` 抢先进入竖向滚动/惯性态。
                        return SwipeOutcome {
                            stop_propagation: true,
                            ..SwipeOutcome::default()
                        };
                    }
                }

                if self.axis != Some(SwipeAxis::Horizontal) {
                    return SwipeOutcome::default();
                }

                let Some(dir) = direction_for_delta(self.accum_x) else {
                    let redraw = self.direction.take().is_some() || self.progress != 0.0;
                    self.progress = 0.0;
                    self.ready = false;
                    self.threshold_anim = None;
                    return SwipeOutcome {
                        redraw,
                        ..SwipeOutcome::default()
                    };
                };

                if !availability.allows(dir) {
                    let redraw = self.direction.take().is_some() || self.progress != 0.0;
                    self.progress = 0.0;
                    self.ready = false;
                    self.threshold_anim = None;
                    return SwipeOutcome {
                        redraw,
                        ..SwipeOutcome::default()
                    };
                }

                let raw = self.accum_x.abs() / SWIPE_THRESHOLD_PX;
                let next_progress = rubber_band_progress(raw);
                let next_ready = raw >= 1.0;
                if next_ready != self.ready {
                    self.ready = next_ready;
                    self.threshold_anim = Some(ThresholdAnim {
                        started_at: Instant::now(),
                        ready: next_ready,
                    });
                }
                let redraw =
                    self.direction != Some(dir) || (next_progress - self.progress).abs() > 0.002;
                self.direction = Some(dir);
                self.progress = next_progress;
                SwipeOutcome {
                    redraw,
                    stop_propagation: true,
                    trigger: None,
                }
            }
            TouchPhase::Ended => {
                let had_horizontal = self.active && self.axis == Some(SwipeAxis::Horizontal);
                let trigger = if had_horizontal && self.ready {
                    self.direction
                } else {
                    None
                };

                let mut redraw = false;
                if had_horizontal
                    && let Some(dir) = self.direction
                    && self.progress > 0.04
                {
                    let now = Instant::now();
                    let frame = self.sample_active(dir, now);
                    self.dismiss = Some(DismissAnim {
                        direction: dir,
                        kind: if trigger.is_some() {
                            DismissKind::Commit
                        } else {
                            DismissKind::Rebound
                        },
                        started_at: now,
                        start_offset: frame.offset,
                        start_scale: frame.scale,
                        start_ready_t: frame.ready_t,
                        start_arc: frame.arc,
                    });
                    redraw = true;
                } else if self.direction.is_some() || self.progress > 0.0 {
                    redraw = true;
                }

                self.active = false;
                self.axis = None;
                self.accum_x = 0.0;
                self.accum_y = 0.0;
                self.direction = None;
                self.progress = 0.0;
                self.ready = false;
                self.threshold_anim = None;

                SwipeOutcome {
                    redraw,
                    // 总是放行 Ended，让下层 `<Scroll>` 清理手势态、不残留悬挂状态。
                    stop_propagation: false,
                    trigger,
                }
            }
            TouchPhase::Cancelled => {
                let redraw = self.clear();
                SwipeOutcome {
                    redraw,
                    ..SwipeOutcome::default()
                }
            }
        }
    }

    fn sample_active(&self, direction: NavigateDirection, now: Instant) -> IndicatorFrame {
        let clamped = self.progress.clamp(0.0, 1.0);
        let eased = ease_out_cubic(clamped);
        let overpull = (self.progress - 1.0).max(0.0) * 34.0;
        let offset = INDICATOR_REST_OFFSET_PX
            + (INDICATOR_MAX_OFFSET_PX - INDICATOR_REST_OFFSET_PX) * eased
            + overpull;

        let mut scale = 0.80 + 0.20 * eased + (self.progress - 1.0).max(0.0) * 0.16;
        let mut ready_t = if self.ready { 1.0 } else { 0.0 };
        let mut halo_t = None;
        let mut needs_frame = false;

        if let Some(anim) = self.threshold_anim {
            let t = (now.saturating_duration_since(anim.started_at).as_secs_f32()
                / THRESHOLD_ANIM_SECS)
                .clamp(0.0, 1.0);
            if t < 1.0 {
                needs_frame = true;
            }
            let blend = ease_out_cubic((t / 0.65).clamp(0.0, 1.0));
            ready_t = if anim.ready { blend } else { 1.0 - blend };
            if anim.ready {
                // 跨过阈值瞬间做一次轻盈的阻尼弹跳 + 扩圈光环。
                let pulse = (t * std::f32::consts::PI).sin() * (1.0 - t) * 0.22;
                scale += pulse + 0.03 * blend;
                if t < 1.0 {
                    halo_t = Some(t);
                }
            }
        } else if self.ready {
            scale += 0.03;
        }

        let arrow_shift = 2.5 * ready_t + (self.progress - 1.0).max(0.0) * 6.0;
        let alpha = (0.15 + 0.85 * eased).clamp(0.0, 1.0);
        IndicatorFrame {
            direction,
            offset,
            scale,
            alpha,
            ready_t,
            arc: clamped,
            arrow_shift,
            halo_t,
            needs_frame,
        }
    }

    pub(crate) fn render_indicator(&mut self, window: &mut Window) -> Option<impl IntoElement> {
        let now = Instant::now();
        let frame = if self.active {
            let dir = self.direction?;
            if self.progress <= 0.03 {
                return None;
            }
            let frame = self.sample_active(dir, now);
            if !frame.needs_frame {
                self.threshold_anim = None;
            }
            frame
        } else if let Some(dismiss) = self.dismiss {
            let dur = match dismiss.kind {
                DismissKind::Rebound => REBOUND_ANIM_SECS,
                DismissKind::Commit => COMMIT_ANIM_SECS,
            };
            let t = (now.saturating_duration_since(dismiss.started_at).as_secs_f32() / dur)
                .clamp(0.0, 1.0);
            if t >= 1.0 {
                self.dismiss = None;
                return None;
            }
            match dismiss.kind {
                DismissKind::Rebound => {
                    let ease = ease_in_cubic(t);
                    IndicatorFrame {
                        direction: dismiss.direction,
                        offset: lerp(dismiss.start_offset, INDICATOR_REST_OFFSET_PX, ease),
                        scale: lerp(dismiss.start_scale, 0.76, ease),
                        alpha: (1.0 - ease).clamp(0.0, 1.0),
                        ready_t: dismiss.start_ready_t * (1.0 - ease),
                        arc: dismiss.start_arc * (1.0 - ease),
                        arrow_shift: 0.0,
                        halo_t: None,
                        needs_frame: true,
                    }
                }
                DismissKind::Commit => {
                    let ease = ease_out_cubic(t);
                    IndicatorFrame {
                        direction: dismiss.direction,
                        offset: dismiss.start_offset + 10.0 * ease,
                        scale: lerp(dismiss.start_scale, 1.18, ease),
                        alpha: (1.0 - ease * ease).clamp(0.0, 1.0),
                        ready_t: dismiss.start_ready_t,
                        arc: 1.0,
                        arrow_shift: 2.5 + 3.0 * ease,
                        halo_t: Some(t),
                        needs_frame: true,
                    }
                }
            }
        } else {
            return None;
        };

        if frame.needs_frame {
            window.request_animation_frame();
        }
        Some(render_frame(frame))
    }
}

#[derive(Clone, Copy, Debug)]
struct IndicatorFrame {
    direction: NavigateDirection,
    offset: f32,
    scale: f32,
    alpha: f32,
    ready_t: f32,
    arc: f32,
    arrow_shift: f32,
    halo_t: Option<f32>,
    needs_frame: bool,
}

fn rubber_band_progress(raw: f32) -> f32 {
    if raw <= 1.0 {
        raw.max(0.0)
    } else {
        let extra = raw - 1.0;
        1.0 + (extra / (1.0 + extra * 1.45)) * 0.28
    }
}

fn ease_out_cubic(t: f32) -> f32 {
    let inv = 1.0 - t.clamp(0.0, 1.0);
    1.0 - inv * inv * inv
}

fn ease_in_cubic(t: f32) -> f32 {
    let t = t.clamp(0.0, 1.0);
    t * t * t
}

fn lerp(a: f32, b: f32, t: f32) -> f32 {
    a + (b - a) * t
}

fn lerp_rgba(a: Rgba, b: Rgba, t: f32) -> Rgba {
    let t = t.clamp(0.0, 1.0);
    Rgba {
        r: lerp(a.r, b.r, t),
        g: lerp(a.g, b.g, t),
        b: lerp(a.b, b.b, t),
        a: lerp(a.a, b.a, t),
    }
}

fn with_alpha(mut color: Rgba, alpha: f32) -> Rgba {
    color.a *= alpha.clamp(0.0, 1.0);
    color
}

fn direction_for_delta(accum_x: f32) -> Option<NavigateDirection> {
    if accum_x > 0.0 {
        Some(NavigateDirection::Back)
    } else if accum_x < 0.0 {
        Some(NavigateDirection::Forward)
    } else {
        None
    }
}

impl crate::Workspace {
    pub(crate) fn handle_swipe_scroll(&mut self, ev: &ScrollEvent, cx: &mut Context<Self>) -> bool {
        if self.main_overlay_open(cx) {
            if self.swipe_nav.clear() {
                cx.notify();
            }
            return false;
        }
        let availability = NavigationAvailability::current(cx);
        let outcome = self.swipe_nav.handle_scroll(ev, availability);
        if outcome.redraw {
            cx.notify();
        }
        if let Some(direction) = outcome.trigger {
            smelt_plugin_api::emit(HostEvent::Navigate(direction), cx);
        }
        outcome.stop_propagation
    }

    pub(crate) fn handle_mouse_navigate(&mut self, ev: &MouseDownEvent, cx: &mut Context<Self>) {
        if self.main_overlay_open(cx) {
            return;
        }
        let direction = match ev.button {
            MouseButton::Navigate(NavigationDirection::Back) => NavigateDirection::Back,
            MouseButton::Navigate(NavigationDirection::Forward) => NavigateDirection::Forward,
            _ => return,
        };
        if NavigationAvailability::current(cx).allows(direction) {
            self.swipe_nav.trigger_pulse(direction);
            cx.notify();
            smelt_plugin_api::emit(HostEvent::Navigate(direction), cx);
        }
    }
}

/// 在窗口左/右边缘渲染跟手滑动的圆形 `←` / `→` 指示浮标（带外圈进度弧、阈值光环与弹性跟手尺寸）。
fn render_frame(frame: IndicatorFrame) -> impl IntoElement {
    let palette = ui_theme::palette();
    let surface_rgba: Rgba = rgb(palette.surface).into();
    let accent_rgba: Rgba = rgb(palette.accent).into();
    let text_rgba: Rgba = rgb(palette.text).into();
    let on_accent_rgba: Rgba = rgb(palette.on_accent).into();

    let bg = lerp_rgba(surface_rgba, accent_rgba, frame.ready_t);
    let border = lerp_rgba(palette.hair_strong, accent_rgba, frame.ready_t);
    let fg = lerp_rgba(text_rgba, on_accent_rgba, frame.ready_t);
    let size = INDICATOR_BASE_SIZE_PX * frame.scale;
    let halo_size = size + 24.0;

    let mut pill = div()
        .absolute()
        .top_0()
        .bottom_0()
        .flex()
        .items_center()
        .justify_center();
    pill = match frame.direction {
        NavigateDirection::Back => pill.left(px(frame.offset)),
        NavigateDirection::Forward => pill.right(px(frame.offset)),
    };

    let halo_layer = frame.halo_t.map(|ht| {
        let halo_ease = ease_out_cubic(ht);
        let halo_r = size * 0.5 + 1.0 + 10.0 * halo_ease;
        let halo_color = with_alpha(accent_rgba, 0.38 * (1.0 - halo_ease) * frame.alpha);
        canvas(
            |_, _, _| {},
            move |bounds, _, window, _| {
                let cx = bounds.origin.x + bounds.size.width * 0.5;
                let cy = bounds.origin.y + bounds.size.height * 0.5;
                let segments = 36;
                let mut builder = PathBuilder::stroke(px(1.8));
                for i in 0..=segments {
                    let angle = (i as f32 / segments as f32) * TAU;
                    let pt = point(cx + px(halo_r * angle.cos()), cy + px(halo_r * angle.sin()));
                    if i == 0 {
                        builder.move_to(pt);
                    } else {
                        builder.line_to(pt);
                    }
                }
                if let Ok(path) = builder.build() {
                    window.paint_path(path, halo_color);
                }
            },
        )
        .absolute()
        .size(px(halo_size))
    });

    let arc_color = with_alpha(accent_rgba, 0.85 * (1.0 - frame.ready_t * 0.5));
    let arc_layer = (frame.arc > 0.02).then(|| {
        let arc_r = size * 0.5 - 1.5;
        let sweep = frame.arc.clamp(0.0, 1.0) * TAU;
        let dir_sign = match frame.direction {
            NavigateDirection::Back => 1.0_f32,
            NavigateDirection::Forward => -1.0_f32,
        };
        canvas(
            |_, _, _| {},
            move |bounds, _, window, _| {
                let cx = bounds.origin.x + bounds.size.width * 0.5;
                let cy = bounds.origin.y + bounds.size.height * 0.5;
                let steps = ((sweep / TAU) * 40.0).ceil().max(4.0) as usize;
                let mut builder = PathBuilder::stroke(px(2.0));
                for i in 0..=steps {
                    let angle = -FRAC_PI_2 + dir_sign * sweep * (i as f32 / steps as f32);
                    let pt = point(cx + px(arc_r * angle.cos()), cy + px(arc_r * angle.sin()));
                    if i == 0 {
                        builder.move_to(pt);
                    } else {
                        builder.line_to(pt);
                    }
                }
                if let Ok(path) = builder.build() {
                    window.paint_path(path, arc_color);
                }
            },
        )
        .absolute()
        .inset_0()
    });

    pill.child(
        div()
            .relative()
            .size(px(halo_size))
            .flex()
            .items_center()
            .justify_center()
            .children(halo_layer)
            .child(
                div()
                    .relative()
                    .size(px(size))
                    .rounded_full()
                    .bg(bg)
                    .border_1()
                    .border_color(border)
                    .opacity(frame.alpha)
                    .shadow(elevation::current().floating.clone())
                    .flex()
                    .items_center()
                    .justify_center()
                    .children(arc_layer)
                    .child(
                        canvas(
                            |_, _, _| {},
                            move |bounds, _, window, _| {
                                let sign = match frame.direction {
                                    NavigateDirection::Back => -1.0_f32,
                                    NavigateDirection::Forward => 1.0_f32,
                                };
                                let cx = bounds.origin.x
                                    + bounds.size.width * 0.5
                                    + px(frame.arrow_shift * sign);
                                let cy = bounds.origin.y + bounds.size.height * 0.5;
                                let shaft_half = px(lerp(6.2, 7.6, frame.ready_t));
                                let head = px(lerp(4.4, 5.2, frame.ready_t));
                                let tip_x = cx + shaft_half * sign;
                                let tail_x = cx - shaft_half * sign;

                                let mut builder =
                                    PathBuilder::stroke(px(lerp(1.85, 2.2, frame.ready_t)));
                                builder.move_to(point(tail_x, cy));
                                builder.line_to(point(tip_x, cy));
                                builder.move_to(point(tip_x - head * sign, cy - head));
                                builder.line_to(point(tip_x, cy));
                                builder.line_to(point(tip_x - head * sign, cy + head));
                                if let Ok(path) = builder.build() {
                                    window.paint_path(path, fg);
                                }
                            },
                        )
                        .size(px(22.0)),
                    ),
            ),
    )
}

#[cfg(test)]
mod tests {
    use gpui::{Modifiers, point};

    use super::*;

    fn scroll(dx: f32, dy: f32, touch_phase: TouchPhase) -> ScrollEvent {
        ScrollEvent {
            position: point(px(100.0), px(100.0)),
            delta: ScrollDelta::Pixels(point(px(dx), px(dy))),
            modifiers: Modifiers::default(),
            touch_phase,
            source: gpui::ScrollSource::Pointer,
        }
    }

    #[test]
    fn horizontal_swipe_back_triggers_past_threshold() {
        let mut state = SwipeNavState::default();
        let avail = NavigationAvailability {
            can_back: true,
            can_forward: false,
        };

        assert_eq!(
            state.handle_scroll(&scroll(0.0, 0.0, TouchPhase::Started), avail),
            SwipeOutcome::default()
        );
        let mid = state.handle_scroll(&scroll(45.0, 4.0, TouchPhase::Moved), avail);
        assert!(mid.redraw);
        assert_eq!(mid.trigger, None);
        assert!(state.direction == Some(NavigateDirection::Back) && !state.ready);

        let ready = state.handle_scroll(&scroll(45.0, 2.0, TouchPhase::Moved), avail);
        assert!(ready.redraw);
        assert!(ready.stop_propagation);
        assert!(state.direction == Some(NavigateDirection::Back) && state.ready);

        let end = state.handle_scroll(&scroll(0.0, 0.0, TouchPhase::Ended), avail);
        assert_eq!(end.trigger, Some(NavigateDirection::Back));
        assert!(end.redraw);
        assert!(state.dismiss.is_some());
    }

    #[test]
    fn unavailable_direction_neither_shows_indicator_nor_triggers() {
        let mut state = SwipeNavState::default();
        let avail = NavigationAvailability {
            can_back: false,
            can_forward: true,
        };

        state.handle_scroll(&scroll(0.0, 0.0, TouchPhase::Started), avail);
        let moved = state.handle_scroll(&scroll(120.0, 0.0, TouchPhase::Moved), avail);
        assert!(!moved.stop_propagation);
        assert_eq!(state.direction, None);

        let end = state.handle_scroll(&scroll(0.0, 0.0, TouchPhase::Ended), avail);
        assert_eq!(end.trigger, None);
    }

    #[test]
    fn vertical_scroll_locks_axis_and_blocks_horizontal_swipe() {
        let mut state = SwipeNavState::default();
        let avail = NavigationAvailability {
            can_back: true,
            can_forward: true,
        };

        state.handle_scroll(&scroll(0.0, 0.0, TouchPhase::Started), avail);
        state.handle_scroll(&scroll(2.0, 20.0, TouchPhase::Moved), avail);
        state.handle_scroll(&scroll(150.0, 0.0, TouchPhase::Moved), avail);
        assert_eq!(state.direction, None);

        let end = state.handle_scroll(&scroll(0.0, 0.0, TouchPhase::Ended), avail);
        assert_eq!(end.trigger, None);
    }

    #[test]
    fn momentum_after_ended_is_ignored() {
        let mut state = SwipeNavState::default();
        let avail = NavigationAvailability {
            can_back: true,
            can_forward: true,
        };

        state.handle_scroll(&scroll(0.0, 0.0, TouchPhase::Started), avail);
        state.handle_scroll(&scroll(30.0, 0.0, TouchPhase::Moved), avail);
        let end = state.handle_scroll(&scroll(0.0, 0.0, TouchPhase::Ended), avail);
        assert_eq!(end.trigger, None);

        let momentum = state.handle_scroll(&scroll(200.0, 0.0, TouchPhase::Moved), avail);
        assert_eq!(momentum, SwipeOutcome::default());
        assert_eq!(state.direction, None);
    }
}
