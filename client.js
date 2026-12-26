window.__ModuleLoader__.load({
  id: 'dsh-plugin-bisect',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useCallback } = React;

    const STATUS_ROUTE = '/api/dsh-bisect.status';
    const TOGGLE_ROUTE = '/api/dsh-bisect.toggle';
    const CONSENT_ROUTE = '/api/dsh-bisect.consent';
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
        consentPending: false,
        unreachable: false,
        loading: true,
        busy: false,
      });
      const [consentDismissed, setConsentDismissed] = useState(false);
      const [consentGuard, setConsentGuard] = useState(true);
      const [consentAutoStart, setConsentAutoStart] = useState(false);
      const [consentSaving, setConsentSaving] = useState(false);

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
            consentPending: Boolean(data?.consentPending),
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
        if (status.busy || consentSaving) return;
        if (status.consentPending) {
          setConsentDismissed(false);
          return;
        }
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
              consentPending: Boolean(data?.consentPending),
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
      }, [refresh, consentSaving, status.busy, status.consentPending, status.enabled, status.loading, status.running, status.unreachable]);

      const submitConsent = useCallback(async (accepted) => {
        if (consentSaving) return;
        setConsentSaving(true);
        setStatus((prev) => ({ ...prev, busy: true }));
        try {
          const res = await fetch(CONSENT_ROUTE, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              accepted: Boolean(accepted),
              enableGuard: Boolean(accepted && consentGuard),
              autoStart: Boolean(accepted && consentGuard && consentAutoStart),
            }),
          });
          if (res.status === 409) {
            try { await refresh(); } catch {}
            setConsentDismissed(true);
            setStatus((prev) => ({
              ...prev,
              consentPending: false,
              busy: false,
              lastError: '',
            }));
            return;
          }
          if (!res.ok) throw new Error('HTTP ' + res.status);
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
            consentPending: Boolean(data?.consentPending),
            unreachable: false,
            loading: false,
            busy: false,
          }));
          if (!data?.consentPending) setConsentDismissed(true);
        } catch (err) {
          setStatus((prev) => ({
            ...prev,
            lastError: err?.message ? String(err.message) : 'network_error',
            busy: false,
          }));
        } finally {
          setConsentSaving(false);
        }
      }, [consentAutoStart, consentGuard, consentSaving, refresh]);

      const onOpenSetup = useCallback(async () => {
        if (status.consentPending) {
          setConsentDismissed(false);
          return;
        }
        setStatus((prev) => ({ ...prev, firstRunNoticePending: false, noticeDismissed: true }));
        try {
          await fetch(OPEN_SETUP_ROUTE, { method: 'POST' });
        } catch {
          // ignore offline error
        }
      }, [status.consentPending]);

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
            flexShrink: 1,
            minWidth: 0,
            maxWidth: '100%',
            transition: 'background-color 0.14s ease, border-color 0.14s ease, opacity 0.14s ease',
          },
        },
        h(ShieldGlyph, { state: visualState }),
        h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 0 } }, label),
      );

      const gearBtn = h(
        'button',
        {
          type: 'button',
          onClick: onOpenSetup,
          title: isEn ? 'Guard settings' : '守护设置',
          'aria-label': isEn ? 'Guard settings' : '守护设置',
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            width: '28px',
            height: '28px',
            padding: 0,
            borderRadius: '7px',
            border: '1px solid transparent',
            background: 'transparent',
            color: 'inherit',
            cursor: 'pointer',
            flexShrink: 0,
            opacity: 0.72,
          },
        },
        h(
          'svg',
          {
            width: 14,
            height: 14,
            viewBox: '0 0 24 24',
            fill: 'none',
            stroke: 'currentColor',
            strokeWidth: 1.7,
            strokeLinecap: 'round',
            strokeLinejoin: 'round',
            'aria-hidden': 'true',
            style: { flexShrink: 0 },
          },
          h('circle', { cx: 12, cy: 12, r: 3 }),
          h('path', {
            d: 'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z',
          }),
        ),
      );
      const controls = h(
        'div',
        {
          'data-dsh-bisect-guard-controls': '1',
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            gap: '2px',
            minWidth: 0,
            maxWidth: '100%',
            flex: '0 1 auto',
          },
        },
        mainBtn,
        gearBtn,
      );

      useEffect(() => {
        if (typeof document === 'undefined' || typeof document.querySelector !== 'function') return undefined;
        const host = document.querySelector('[data-dsh-bisect-guard-controls]');
        const parent = host && host.parentElement;
        if (!parent || !parent.style) return undefined;
        const prev = {
          flexWrap: parent.style.flexWrap,
          alignItems: parent.style.alignItems,
          rowGap: parent.style.rowGap,
          columnGap: parent.style.columnGap,
        };
        parent.style.flexWrap = 'wrap';
        parent.style.alignItems = 'center';
        parent.style.rowGap = '4px';
        parent.style.columnGap = '4px';
        return () => {
          parent.style.flexWrap = prev.flexWrap;
          parent.style.alignItems = prev.alignItems;
          parent.style.rowGap = prev.rowGap;
          parent.style.columnGap = prev.columnGap;
        };
      }, []);

      const showConsent =
        Boolean(status.consentPending) &&
        !consentDismissed &&
        !status.unreachable &&
        !status.loading;
      if (!showConsent) {
        return controls;
      }

      const consentCheckboxStyle = { display: 'flex', alignItems: 'flex-start', gap: '8px', marginBottom: '10px', cursor: 'pointer' };
      const consentModal = h(
        'div',
        {
          role: 'dialog',
          'aria-modal': 'true',
          'aria-label': isEn ? 'Crash Guard consent' : '开启防崩守护',
          style: {
            position: 'fixed',
            inset: 0,
            zIndex: 2147483000,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            background: 'rgba(15, 23, 42, 0.42)',
            padding: '16px',
          },
        },
        h(
          'div',
          {
            style: {
              width: 'min(440px, 100%)',
              borderRadius: '14px',
              border: '1px solid rgba(148, 163, 184, 0.35)',
              background: '#ffffff',
              color: '#0f172a',
              boxShadow: '0 18px 48px rgba(15, 23, 42, 0.28)',
              padding: '18px 18px 14px',
              fontSize: '13px',
              lineHeight: 1.55,
            },
          },
          h(
            'div',
            { style: { fontWeight: 700, fontSize: '15px', marginBottom: '6px' } },
            isEn ? 'Enable Crash Guard?' : '开启防崩守护？',
          ),
          h(
            'div',
            { style: { color: '#475569', marginBottom: '12px' } },
            isEn
              ? 'If DSH fails to start, Crash Guard can disable the suspected plugin and open the recovery window. It is opt-in and can be changed at any time from the Guard button or Settings.'
              : '当 DSH 启动失败时，防崩守护会自动禁用疑似问题插件并弹出修复窗口。需要你明确同意后才会开启，之后可随时在左下角守护按钮或设置中更改。',
          ),
          h(
            'label',
            { style: consentCheckboxStyle },
            h('input', {
              type: 'checkbox',
              checked: Boolean(consentGuard),
              disabled: consentSaving,
              onChange: (event) => {
                const next = Boolean(event?.target?.checked);
                setConsentGuard(next);
                if (!next) setConsentAutoStart(false);
              },
              style: { marginTop: '2px' },
            }),
            h(
              'span',
              null,
              h('div', { style: { fontWeight: 600 } }, isEn ? 'Crash Guard' : '防崩守护'),
              h(
                'div',
                { style: { color: '#64748b', fontSize: '12px' } },
                isEn ? 'Recommended. Detects startup failures and offers one-click recovery.' : '推荐开启。检测启动失败并提供一键修复。',
              ),
            ),
          ),
          h(
            'label',
            { style: { ...consentCheckboxStyle, opacity: consentGuard ? 1 : 0.55 } },
            h('input', {
              type: 'checkbox',
              checked: Boolean(consentGuard && consentAutoStart),
              disabled: consentSaving || !consentGuard,
              onChange: (event) => setConsentAutoStart(Boolean(event?.target?.checked)),
              style: { marginTop: '2px' },
            }),
            h(
              'span',
              null,
              h('div', { style: { fontWeight: 600 } }, isEn ? 'Start with system (auto-start)' : '随系统启动（开机自启）'),
              h(
                'div',
                { style: { color: '#64748b', fontSize: '12px' } },
                isEn ? 'Optional and off by default. Watches DSH after login.' : '可选，默认不勾选。登录系统后自动启动看门狗。',
              ),
            ),
          ),
          h(
            'div',
            { style: { display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '14px' } },
            h(
              'button',
              {
                type: 'button',
                disabled: consentSaving,
                onClick: () => submitConsent(false),
                style: {
                  padding: '7px 12px',
                  borderRadius: '8px',
                  border: '1px solid #cbd5e1',
                  background: '#ffffff',
                  color: '#334155',
                  fontSize: '12.5px',
                  cursor: consentSaving ? 'not-allowed' : 'pointer',
                },
              },
              isEn ? 'Not now' : '暂不开启',
            ),
            h(
              'button',
              {
                type: 'button',
                disabled: consentSaving,
                onClick: () => submitConsent(true),
                style: {
                  padding: '7px 14px',
                  borderRadius: '8px',
                  border: 'none',
                  background: '#0f172a',
                  color: '#ffffff',
                  fontSize: '12.5px',
                  fontWeight: 500,
                  cursor: consentSaving ? 'not-allowed' : 'pointer',
                },
              },
              consentSaving
                ? isEn ? 'Saving…' : '保存中…'
                : isEn
                  ? consentGuard ? 'Enable Guard' : 'Save choice'
                  : consentGuard ? '启用守护' : '保存选择',
            ),
          ),
        ),
      );

      return h(React.Fragment, null, controls, consentModal);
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
