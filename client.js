window.__ModuleLoader__.load({
  id: 'dsh-plugin-bisect',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useCallback } = React;

    const STATUS_ROUTE = '/api/dsh-bisect.status';
    const TOGGLE_ROUTE = '/api/dsh-bisect.toggle';
    const SLOT_NAME = 'sidebar.footer.action';
    const SLOT_KEY = 'dsh-plugin-bisect/guard-switch';

    function ShieldGlyph({ active }) {
      return h(
        'svg',
        {
          width: 14,
          height: 14,
          viewBox: '0 0 16 16',
          fill: 'none',
          'aria-hidden': 'true',
          style: { flexShrink: 0 },
        },
        h('path', {
          d: 'M8 1.5L13.5 3.8V7.6C13.5 11.1 11.1 13.8 8 14.8C4.9 13.8 2.5 11.1 2.5 7.6V3.8L8 1.5Z',
          stroke: active ? '#059669' : 'currentColor',
          strokeWidth: 1.4,
          fill: active ? 'rgba(5, 150, 105, 0.14)' : 'none',
        }),
        active
          ? h('path', {
              d: 'M5.7 8.1L7.3 9.7L10.5 6.4',
              stroke: '#059669',
              strokeWidth: 1.5,
              strokeLinecap: 'round',
              strokeLinejoin: 'round',
            })
          : null,
      );
    }

    function GuardFooterButton() {
      const [status, setStatus] = useState({
        enabled: false,
        running: false,
        loading: true,
        busy: false,
      });

      const refresh = useCallback(async () => {
        try {
          const res = await fetch(STATUS_ROUTE, { cache: 'no-store' });
          if (!res.ok) return;
          const data = await res.json();
          setStatus((prev) => ({
            ...prev,
            enabled: Boolean(data?.enabled),
            running: Boolean(data?.running),
            loading: false,
          }));
        } catch {
          setStatus((prev) => ({ ...prev, loading: false }));
        }
      }, []);

      useEffect(() => {
        refresh();
        const timer = setInterval(refresh, 4000);
        return () => clearInterval(timer);
      }, [refresh]);

      const onToggle = useCallback(async () => {
        if (status.busy) return;
        const isDegradedNow = Boolean(status.enabled && !status.running && !status.loading);
        const nextEnabled = isDegradedNow ? true : !status.enabled;
        setStatus((prev) => ({ ...prev, busy: true }));
        try {
          const res = await fetch(TOGGLE_ROUTE, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ enabled: nextEnabled }),
          });
          if (res.ok) {
            const data = await res.json();
            setStatus({
              enabled: Boolean(data?.enabled),
              running: Boolean(data?.running),
              loading: false,
              busy: false,
            });
            return;
          }
        } catch {
          // fall through to clear busy
        }
        setStatus((prev) => ({ ...prev, busy: false }));
      }, [status.busy, status.enabled]);

      const active = Boolean(status.enabled);
      const isRunning = active && Boolean(status.running);
      const isDegraded = active && !isRunning && !status.loading;
      const label = !active ? '守护: 关' : isDegraded ? '守护: 异常' : '守护: 开';
      const title = !active
        ? '防崩守护已关闭（点击开启并行看门狗）'
        : isDegraded
          ? '守护偏好已开启，但看门狗当前未运行（点击重新拉起或关闭）'
          : '防崩守护看门狗正在运行（点击关闭）';
      const accent = isDegraded ? '#d97706' : '#059669';
      const bg = isDegraded ? 'rgba(217, 119, 6, 0.1)' : 'rgba(5, 150, 105, 0.1)';
      const border = isDegraded ? 'rgba(217, 119, 6, 0.4)' : 'rgba(5, 150, 105, 0.35)';

      return h(
        'button',
        {
          type: 'button',
          onClick: onToggle,
          disabled: status.busy,
          title,
          'aria-pressed': active,
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            gap: '6px',
            height: '28px',
            padding: '0 9px',
            borderRadius: '7px',
            border: active ? '1px solid ' + border : '1px solid rgba(148, 163, 184, 0.28)',
            background: active ? bg : 'transparent',
            color: active ? accent : 'inherit',
            fontSize: '12px',
            fontWeight: 500,
            lineHeight: 1,
            cursor: status.busy ? 'wait' : 'pointer',
            whiteSpace: 'nowrap',
            flexShrink: 0,
          },
        },
        h(ShieldGlyph, { active: isRunning }),
        h('span', null, label),
      );
    }

    return {
      name: 'dsh-plugin-bisect',
      inject: ['slots'],
      apply(ctx) {
        if (!ctx?.slots || typeof ctx.slots.register !== 'function') {
          return () => {};
        }
        const registerSlot = () =>
          ctx.slots.register(
            { name: SLOT_NAME, id: 'dsh-plugin-bisect-guard-switch', key: SLOT_KEY },
            GuardFooterButton,
          );

        const dispose =
          typeof ctx.slots.inject === 'function'
            ? ctx.slots.inject(SLOT_NAME, registerSlot)
            : registerSlot();

        return () => {
          try {
            if (typeof dispose === 'function') dispose();
          } catch {
            // ignore teardown error
          }
        };
      },
    };
  },
});
