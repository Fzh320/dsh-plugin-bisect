window.__ModuleLoader__.load({
  id: 'dsh-plugin-bisect',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useCallback } = React;

    const STATUS_ROUTE = '/api/dsh-bisect.status';
    const TOGGLE_ROUTE = '/api/dsh-bisect.toggle';
    const ACK_NOTICE_ROUTE = '/api/dsh-bisect.ack-notice';
    const OPEN_SETUP_ROUTE = '/api/dsh-bisect.open-setup';
    const SLOT_NAME = 'sidebar.footer.action';
    const SLOT_KEY = 'dsh-plugin-bisect/guard-switch';

    function ShieldGlyph({ state }) {
      const color =
        state === 'running'
          ? '#059669'
          : state === 'degraded'
            ? '#d97706'
            : state === 'unreachable'
              ? '#dc2626'
              : 'currentColor';
      const fill =
        state === 'running'
          ? 'rgba(5, 150, 105, 0.14)'
          : state === 'degraded'
            ? 'rgba(217, 119, 6, 0.14)'
            : state === 'unreachable'
              ? 'rgba(220, 38, 38, 0.1)'
              : 'none';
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
          stroke: color,
          strokeWidth: 1.4,
          fill,
        }),
        state === 'running'
          ? h('path', {
              d: 'M5.7 8.1L7.3 9.7L10.5 6.4',
              stroke: '#059669',
              strokeWidth: 1.5,
              strokeLinecap: 'round',
              strokeLinejoin: 'round',
            })
          : state === 'degraded' || state === 'unreachable'
            ? h('path', {
                d: 'M8 5.2V8.6M8 10.9H8.01',
                stroke: color,
                strokeWidth: 1.5,
                strokeLinecap: 'round',
              })
            : null,
      );
    }

    function GuardFooterButton() {
      const [status, setStatus] = useState({
        enabled: false,
        running: false,
        watchPid: null,
        lastError: '',
        langPreference: 'auto',
        lang: '',
        firstRunNoticePending: false,
        noticeDismissed: false,
        unreachable: false,
        loading: true,
        busy: false,
      });

      const refresh = useCallback(async () => {
        try {
          const res = await fetch(STATUS_ROUTE, { cache: 'no-store' });
          if (!res.ok) {
            setStatus((prev) => ({
              ...prev,
              unreachable: true,
              lastError: 'HTTP ' + res.status,
              loading: false,
            }));
            return;
          }
          const data = await res.json();
          setStatus((prev) => ({
            ...prev,
            enabled: Boolean(data?.enabled),
            running: Boolean(data?.running),
            watchPid: data?.watchPid || null,
            lastError: typeof data?.lastError === 'string' ? data.lastError : '',
            langPreference: data?.langPreference || prev.langPreference || 'auto',
            lang: data?.lang === 'zh' || data?.lang === 'en' ? data.lang : prev.lang,
            firstRunNoticePending: Boolean(data?.firstRunNoticePending),
            unreachable: false,
            loading: false,
          }));
        } catch (err) {
          setStatus((prev) => ({
            ...prev,
            unreachable: true,
            lastError: err?.message ? String(err.message) : 'network_error',
            loading: false,
          }));
        }
      }, []);

      useEffect(() => {
        let timer = null;
        const startPolling = () => {
          if (timer !== null) return;
          timer = setInterval(refresh, 4000);
        };
        const stopPolling = () => {
          if (timer !== null) {
            clearInterval(timer);
            timer = null;
          }
        };
        const isVisible = () =>
          typeof document === 'undefined' || document.visibilityState !== 'hidden';

        refresh();
        if (isVisible()) {
          startPolling();
        }

        const onVisibility = () => {
          if (isVisible()) {
            refresh();
            startPolling();
          } else {
            stopPolling();
          }
        };
        if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
          document.addEventListener('visibilitychange', onVisibility);
        }

        return () => {
          stopPolling();
          if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
            document.removeEventListener('visibilitychange', onVisibility);
          }
        };
      }, [refresh]);

      const onToggle = useCallback(async () => {
        if (status.busy) return;
        if (status.unreachable) {
          setStatus((prev) => ({ ...prev, busy: true }));
          await refresh();
          setStatus((prev) => ({ ...prev, busy: false }));
          return;
        }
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
            setStatus((prev) => ({
              ...prev,
              enabled: Boolean(data?.enabled),
              running: Boolean(data?.running),
              watchPid: data?.watchPid || null,
              lastError:
                typeof data?.spawnError === 'string' && data.spawnError
                  ? data.spawnError
                  : typeof data?.lastError === 'string'
                    ? data.lastError
                    : '',
              langPreference: data?.langPreference || prev.langPreference || 'auto',
              lang: data?.lang === 'zh' || data?.lang === 'en' ? data.lang : prev.lang,
              firstRunNoticePending: Boolean(data?.firstRunNoticePending),
              unreachable: false,
              loading: false,
              busy: false,
            }));
            return;
          }
          setStatus((prev) => ({
            ...prev,
            unreachable: true,
            lastError: 'HTTP ' + res.status,
            busy: false,
          }));
          return;
        } catch (err) {
          setStatus((prev) => ({
            ...prev,
            unreachable: true,
            lastError: err?.message ? String(err.message) : 'network_error',
            busy: false,
          }));
        }
      }, [refresh, status.busy, status.enabled, status.loading, status.running, status.unreachable]);

      const onDismissNotice = useCallback(async () => {
        setStatus((prev) => ({ ...prev, firstRunNoticePending: false, noticeDismissed: true }));
        try {
          await fetch(ACK_NOTICE_ROUTE, { method: 'POST' });
        } catch {
          // ignore offline error
        }
      }, []);

      const onOpenSetup = useCallback(async () => {
        setStatus((prev) => ({ ...prev, firstRunNoticePending: false, noticeDismissed: true }));
        try {
          await fetch(OPEN_SETUP_ROUTE, { method: 'POST' });
        } catch {
          // ignore offline error
        }
      }, []);

      const active = Boolean(status.enabled);
      const isRunning = !status.unreachable && active && Boolean(status.running);
      const isDegraded = !status.unreachable && active && !isRunning && !status.loading;
      const visualState = status.unreachable
        ? 'unreachable'
        : isRunning
          ? 'running'
          : isDegraded
            ? 'degraded'
            : 'off';

      const browserLocale =
        (typeof document !== 'undefined' && document.documentElement?.lang) ||
        (typeof navigator !== 'undefined' &&
          ((Array.isArray(navigator.languages) && navigator.languages[0]) || navigator.language)) ||
        '';
      const resolvedLang =
        status.langPreference === 'zh' || status.langPreference === 'en'
          ? status.langPreference
          : browserLocale
            ? /^zh\b/i.test(browserLocale)
              ? 'zh'
              : 'en'
            : status.lang === 'en' || status.lang === 'zh'
              ? status.lang
              : 'zh';
      const isEn = resolvedLang === 'en';

      const label = status.busy
        ? isEn
          ? 'Working…'
          : '处理中…'
        : status.unreachable
          ? isEn
            ? 'Guard: Offline'
            : '守护: 失联'
          : !active
            ? isEn
              ? 'Guard: Off'
              : '守护: 关'
            : isDegraded
              ? isEn
                ? 'Guard: Issue'
                : '守护: 异常'
              : isEn
                ? 'Guard: On'
                : '守护: 开';

      const errorSuffix = status.lastError
        ? isEn
          ? ' (' + status.lastError + ')'
          : '（' + status.lastError + '）'
        : '';
      const title = status.unreachable
        ? isEn
          ? 'Crash Guard unavailable' + errorSuffix + ' — click to retry'
          : '暂无法连接防崩守护' + errorSuffix + '，点击重试'
        : !active
          ? isEn
            ? 'Crash Guard is off (click to enable)'
            : '防崩守护已关闭（点击开启）'
          : isDegraded
            ? isEn
              ? 'Crash Guard paused' + errorSuffix + ' (click to restart)'
              : '防崩守护未运行' + errorSuffix + '（点击重试）'
            : isEn
              ? 'Crash Guard is active (click to turn off)'
              : '防崩守护已开启，崩溃时自动排查插件（点击关闭）';

      const accent =
        visualState === 'unreachable'
          ? '#dc2626'
          : visualState === 'degraded'
            ? '#d97706'
            : '#059669';
      const bg =
        visualState === 'unreachable'
          ? 'rgba(220, 38, 38, 0.08)'
          : visualState === 'degraded'
            ? 'rgba(217, 119, 6, 0.1)'
            : 'rgba(5, 150, 105, 0.1)';
      const border =
        visualState === 'unreachable'
          ? 'rgba(220, 38, 38, 0.35)'
          : visualState === 'degraded'
            ? 'rgba(217, 119, 6, 0.4)'
            : 'rgba(5, 150, 105, 0.35)';

      const mainBtn = h(
        'button',
        {
          type: 'button',
          onClick: onToggle,
          disabled: status.busy,
          title,
          'aria-pressed': active && !status.unreachable,
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            gap: '6px',
            height: '28px',
            padding: '0 9px',
            borderRadius: '7px',
            border:
              visualState === 'off'
                ? '1px solid rgba(148, 163, 184, 0.28)'
                : '1px solid ' + border,
            background: visualState === 'off' ? 'transparent' : bg,
            color: visualState === 'off' ? 'inherit' : accent,
            fontSize: '12px',
            fontWeight: 500,
            lineHeight: 1,
            cursor: status.busy ? 'wait' : 'pointer',
            opacity: status.busy ? 0.72 : 1,
            whiteSpace: 'nowrap',
            flexShrink: 0,
            transition: 'background-color 0.14s ease, border-color 0.14s ease, opacity 0.14s ease',
          },
        },
        h(ShieldGlyph, { state: visualState }),
        h('span', null, label),
      );

      if (!status.firstRunNoticePending || status.noticeDismissed || status.unreachable) {
        return mainBtn;
      }

      const noticeTitle = isEn
        ? 'Crash Guard & Login Auto-Start Enabled'
        : '已默认开启防崩与开机自启守护';
      const noticeDesc = isEn
        ? 'Crashes will automatically show the recovery tool. You can turn this off anytime in Settings.'
        : '发生崩溃时会自动弹出修复窗口；如需关闭可随时在设置中关闭。';
      const btnSettingsLabel = isEn ? 'Settings' : '去设置';
      const btnGotItLabel = isEn ? 'Got it' : '知道了';

      return h(
        'div',
        { style: { position: 'relative', display: 'inline-flex', alignItems: 'center' } },
        mainBtn,
        h(
          'div',
          {
            role: 'dialog',
            style: {
              position: 'absolute',
              left: 0,
              bottom: '36px',
              width: '248px',
              padding: '10px 12px',
              borderRadius: '10px',
              border: '1px solid rgba(148, 163, 184, 0.35)',
              background: '#ffffff',
              color: '#0f172a',
              boxShadow: '0 10px 28px rgba(15, 23, 42, 0.16)',
              zIndex: 9999,
              fontSize: '12px',
              lineHeight: 1.45,
            },
          },
          h('div', { style: { fontWeight: 600, marginBottom: '4px' } }, noticeTitle),
          h('div', { style: { color: '#475569', marginBottom: '8px' } }, noticeDesc),
          h(
            'div',
            { style: { display: 'flex', justifyContent: 'flex-end', gap: '6px' } },
            h(
              'button',
              {
                type: 'button',
                onClick: onOpenSetup,
                style: {
                  padding: '4px 8px',
                  borderRadius: '6px',
                  border: '1px solid #cbd5e1',
                  background: '#ffffff',
                  color: '#334155',
                  fontSize: '11.5px',
                  cursor: 'pointer',
                },
              },
              btnSettingsLabel,
            ),
            h(
              'button',
              {
                type: 'button',
                onClick: onDismissNotice,
                style: {
                  padding: '4px 9px',
                  borderRadius: '6px',
                  border: 'none',
                  background: '#0f172a',
                  color: '#ffffff',
                  fontSize: '11.5px',
                  fontWeight: 500,
                  cursor: 'pointer',
                },
              },
              btnGotItLabel,
            ),
          ),
        ),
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
