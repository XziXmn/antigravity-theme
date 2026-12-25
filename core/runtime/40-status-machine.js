/**
 * Part 40: 4-State Session Status State Machine (Pure / Testable)
 *
 * ZERO DOM/window dependencies so Node unit tests can evaluate this file directly via `node:vm`.
 * Depends optionally on `normalizeModelMatchKey` from Part 30 (provides local fallback if absent).
 *
 * Visual States:
 *   - 'idle'    : Session ready (steady blue indicator)
 *   - 'running' : Active LLM / Compact / Tool step progressing (pulsing blue indicator)
 *   - 'slow'    : Waiting >= 60s without first byte/progress, model retry, or brief disconnect (3s-11s) (pulsing yellow indicator)
 *   - 'error'   : Offline, disconnect >= 12s, API/step failure, or background service timeout (pulsing red indicator)
 */
  const WAIT_DEFAULTS = Object.freeze({
    SLOW_WAIT_SEC: 60,
    UNCONN_WARN_SEC: 3,
    UNCONN_ERROR_SEC: 12,
    HEARTBEAT_STALE_MS: 90000,
    VISIBLE_GRACE_MS: 20000
  });

  function fmtWaitDuration(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    if (s < 60) return s + 's';
    const m = Math.floor(s / 60);
    const r = s % 60;
    return m + 'm' + (r > 0 ? String(r).padStart(2, '0') + 's' : '');
  }

  function isUserCancelError(msg) {
    const s = String(msg || '').trim();
    if (!s) return false;
    return /(\bcontext\s+canceled\b|\bcancell?ed\s+by\s+user\b|\baborted\s+by\s+user\b|\buser\s+cancell?ed\b)/i.test(
      s
    );
  }

  function escapeStatusHtml(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function _fallbackCleanModelLabel(raw) {
    return String(raw || '')
      .trim()
      .replace(/^(?:Select model|Model(?:\s+selector)?)(?:,\s*current)?:\s*/i, '')
      .replace(/^(?:选择|選擇)?模型(?:选择器|選擇器)?(?:[，,]\s*(?:当前|目前))?[：:]\s*/, '')
      .replace(
        /[。.]\s*(?:适用于|適用於|智能体(?:正在)?运行期间|智慧代理(?:正在)?執行期間|代理(?:正在)?執行期間|会话中途无法|對話進行中無法)[\s\S]*$/,
        ''
      )
      .replace(/,\s*(?:Model\s+cannot\s+be\s+changed|Cannot\s+be\s+changed|Disabled|Locked)[\s\S]*$/i, '')
      .replace(
        /\s*[（(]\s*(?:Model\s+cannot\s+be\s+changed|Cannot\s+be\s+changed|智能体(?:正在)?运行期间无法(?:切换|更改)模型|智慧代理(?:正在)?執行期間無法(?:切換|更改)模型|会话中途无法更改)[^）)]*[）)]\s*$/i,
        ''
      )
      .trim();
  }

  function _fallbackNormalizeModelKey(label) {
    return _fallbackCleanModelLabel(label)
      .toLowerCase()
      .replace(/\(\s*extra[\s_-]*high\s*\)|\bextra[\s_-]*high\b/g, 'extrahigh')
      .replace(/\(\s*x[\s_-]*high\s*\)|\bx[\s_-]*high\b/g, 'extrahigh')
      .replace(/\(\s*extra\s*\)|\bextra\b/g, 'extrahigh')
      .replace(/[（(]\s*(?:极高|極高)\s*[）)]|(?:\s+|(?<=[a-z0-9]))(?:极高|極高)(?=\s|$)/g, 'extrahigh')
      .replace(/[（(]\s*最大\s*[）)]|(?:\s+|(?<=[a-z0-9]))最大(?=\s|$)/g, 'max')
      .replace(/[（(]\s*(?:最小|最低)\s*[）)]|(?:\s+|(?<=[a-z0-9]))(?:最小|最低)(?=\s|$)/g, 'minimal')
      .replace(/[（(]\s*持久\s*[）)]|(?:\s+|(?<=[a-z0-9]))持久(?=\s|$)/g, 'persistent')
      .replace(/[（(]\s*高\s*[）)]|(?:\s+|(?<=[a-z0-9]))高(?=\s|$)/g, 'high')
      .replace(/[（(]\s*中\s*[）)]|(?:\s+|(?<=[a-z0-9]))中(?=\s|$)/g, 'medium')
      .replace(/[（(]\s*低\s*[）)]|(?:\s+|(?<=[a-z0-9]))低(?=\s|$)/g, 'low')
      .replace(/[^a-z0-9]+/g, '');
  }

  function _formatDisplayModelLabel(label) {
    const cleanFn = typeof cleanModelLabel === 'function' ? cleanModelLabel : _fallbackCleanModelLabel;
    return cleanFn(label)
      .replace(/\(\s*(?:x[\s_-]*high|extra[\s_-]*high)\s*\)/gi, '(Extra High)')
      .replace(/\bx[\s_-]*high\b/gi, 'Extra High');
  }

  function _isOrchestratorModelLabel(label) {
    const s = String(label || '').trim();
    return /^orchestrator\b/i.test(s) || /\(\s*orchestrator\s*\)\s*$/i.test(s);
  }

  function _stripOrchestratorMarker(label) {
    return String(label || '')
      .trim()
      .replace(/^orchestrator\b[\s:·-]*/i, '')
      .replace(/\(\s*orchestrator\s*\)\s*$/i, '')
      .trim();
  }

  function _isOrchestratorRoutableGemini(label) {
    const s = String(label || '').trim();
    return Boolean(s && (_isOrchestratorModelLabel(s) || /^gemini\b/i.test(s)));
  }

  function _isModelSwitchDetected(curModelDisplay, lastModelDisplay, normModelFn) {
    const curNorm = normModelFn(curModelDisplay);
    const lastNorm = lastModelDisplay ? normModelFn(lastModelDisplay) : '';
    if (!curNorm || !lastNorm || curNorm === lastNorm) return false;
    const curIsOrch = _isOrchestratorModelLabel(curModelDisplay);
    const lastIsOrch = _isOrchestratorModelLabel(lastModelDisplay);
    if (curIsOrch || lastIsOrch) {
      const curStripped = normModelFn(_stripOrchestratorMarker(curModelDisplay));
      const lastStripped = normModelFn(_stripOrchestratorMarker(lastModelDisplay));
      if (curStripped && lastStripped && curStripped === lastStripped) {
        return false;
      }
      if (curIsOrch && _isOrchestratorRoutableGemini(lastModelDisplay)) {
        return false;
      }
      if (lastIsOrch && lastStripped && curNorm.includes(lastStripped) && _isOrchestratorRoutableGemini(curModelDisplay)) {
        return false;
      }
    }
    return true;
  }

  function computeStatusSnapshot({
    now = Date.now(),
    st = null,
    live = null,
    waitSec = 0,
    unconnSec = 0,
    lastHb = 0,
    visibleSince = 0,
    documentHidden = false,
    navigatorOnline = true,
    hasConversation = true,
    curModel = '',
    flowRecovery = null,
    flowCompacting = false,
    limits = WAIT_DEFAULTS
  } = {}) {
    const cfg = Object.assign({}, WAIT_DEFAULTS, limits || {});
    const normModelFn =
      typeof normalizeModelMatchKey === 'function' ? normalizeModelMatchKey : _fallbackNormalizeModelKey;

    const liveUsable = Boolean(live && live.matched);
    const hasProvider = Boolean(liveUsable && live.hasProvider);
    const aspStatus = hasProvider ? Number(live.aspStatus || 0) : -1;
    const effRunStatus = hasProvider ? Number(live.effRunStatus || 0) : -1;
    const hasTrajectory = Boolean(hasProvider && live.hasTrajectory);
    const execCase = hasProvider ? String(live.execCase || '') : '';
    const loadingText = liveUsable ? String(live.loadingText || '').trim() : '';
    const loadingRetryMatch = loadingText
      ? loadingText.match(/(?:retrying|Model unavailable|attempt\s*\d+\/\d+|重试|暂不可用|不可用).*$/i)
      : null;
    const stopBtnActive = Boolean(liveUsable && live.stopBtnActive);

    // Explicitly do NOT require live.fullyIdle === true: Antigravity often leaves background flags non-idle after completion.
    const liveDefinitelyStopped = Boolean(
      hasProvider &&
        hasTrajectory &&
        effRunStatus === 1 &&
        !stopBtnActive &&
        execCase !== 'modelRequest' &&
        !loadingRetryMatch
    );

    const stKindRaw = st && st.pendingKind ? String(st.pendingKind) : 'idle';
    const stKind =
      stKindRaw === 'llm' || stKindRaw === 'compact' || stKindRaw === 'tool' ? stKindRaw : 'idle';
    const liveBusy = Boolean(
      hasProvider
        ? effRunStatus === 2 || execCase === 'modelRequest' || loadingRetryMatch || stopBtnActive
        : loadingRetryMatch || stopBtnActive
    );

    const isFlowCompacting = Boolean(flowCompacting);
    let effKind = stKind;
    if (isFlowCompacting && effKind === 'idle') {
      effKind = 'compact';
    } else if (effKind === 'idle' && liveBusy) {
      effKind = 'llm';
    }
    const isExecuting = Boolean(
      isFlowCompacting || (!liveDefinitelyStopped && (effKind === 'llm' || effKind === 'compact' || effKind === 'tool'))
    );
    if (!isExecuting) {
      effKind = 'idle';
    }

    const liveErrRaw = hasProvider && live.lastStepErrorMsg ? String(live.lastStepErrorMsg).trim() : '';
    const isLiveNonCancelErr = Boolean(liveErrRaw && !isUserCancelError(liveErrRaw));

    const stRetrying = Boolean(st && st.pendingRetrying);
    const hasLiveRetrySignal = Boolean(
      execCase === 'modelRequest' &&
        ((live.execAttempt && Number(live.execAttempt) > 1) ||
          (live.execRetryAtMs && Number(live.execRetryAtMs) > now))
    );
    const liveRetrying = Boolean(
      isExecuting &&
        (Boolean(loadingRetryMatch) ||
          (hasProvider && hasLiveRetrySignal))
    );
    const isRetrying = Boolean(isExecuting && !liveDefinitelyStopped && (stRetrying || liveRetrying));

    const isStreamUnconnected = Boolean(hasConversation && hasProvider && aspStatus === 0 && !hasTrajectory);
    const unconnDurSec = Math.max(0, Math.floor(Number(unconnSec) || 0));
    const waitDurSec = Math.max(0, Math.floor(Number(waitSec) || 0));

    const offlineProblem = !navigatorOnline ? '当前网络已断开（离线），无法连接到模型服务' : '';
    const unconnProblem =
      isStreamUnconnected && unconnDurSec >= cfg.UNCONN_ERROR_SEC
        ? '会话流未连接或重连超时（已等待 ' + fmtWaitDuration(unconnDurSec) + '）'
        : '';
    const unconnSlow = Boolean(
      isStreamUnconnected && unconnDurSec >= cfg.UNCONN_WARN_SEC && unconnDurSec < cfg.UNCONN_ERROR_SEC
    );

    const stErrRaw = st && st.lastErrorMsg ? String(st.lastErrorMsg).trim() : '';
    const stErrNonCancel = stErrRaw && !isUserCancelError(stErrRaw) ? stErrRaw : '';
    const apiErrMsg = !isExecuting ? stErrNonCancel || (isLiveNonCancelErr ? liveErrRaw : '') : '';

    const hbMs = Number(lastHb) || 0;
    const visMs = Number(visibleSince) || 0;
    const daemonProblem =
      !documentHidden &&
      hbMs > 0 &&
      now - hbMs > cfg.HEARTBEAT_STALE_MS &&
      (visMs === 0 || now - visMs >= cfg.VISIBLE_GRACE_MS)
        ? '后台统计服务响应超时（超过 ' + fmtWaitDuration((now - hbMs) / 1000) + ' 未收到心跳）'
        : '';

    const curModelDisplay = _formatDisplayModelLabel(curModel);
    const lastModelDisplay = _formatDisplayModelLabel(st && st.lastModelLabel ? st.lastModelLabel : '');
    const modelSwitched = _isModelSwitchDetected(curModelDisplay, lastModelDisplay, normModelFn);

    const isModelWaiting = Boolean(isExecuting && waitDurSec >= cfg.SLOW_WAIT_SEC);
    const hardErrMsg = offlineProblem || unconnProblem || apiErrMsg;

    const flowRecActive = Boolean(flowRecovery && flowRecovery.active && (!flowRecovery.expiresAt || flowRecovery.expiresAt > now));
    const flowRecDone = Boolean(!flowRecActive && flowRecovery && flowRecovery.doneText && (!flowRecovery.expiresAt || flowRecovery.expiresAt > now));
    const formatFlowRecChip = (fr) => {
      if (!fr) return '';
      const stg = String(fr.stage || '');
      const rsn = String(fr.reason || '');
      if (stg === 'staging') {
        if (rsn === 'refusal') return '拒答 · 软重试中';
        if (rsn === 'filter') return '拦截 · 软重试中';
        if (rsn === 'empty') return '空响应 · 重试中';
        return '软重试中';
      }
      if (stg === 'soft-retry') {
        const step = fr.attempt && fr.maxAttempts ? ' ' + fr.attempt + '/' + fr.maxAttempts : '';
        return (rsn === 'refusal' ? '拒答软重试' : '软重试中') + step;
      }
      if (stg === 'continue') {
        const step = fr.attempt && fr.maxAttempts ? ' ' + fr.attempt + '/' + fr.maxAttempts : '';
        return '自动续写中' + step;
      }
      if (stg === 'remap') return '切换备用模型重试';
      return '软重试中';
    };

    let visualState = 'idle';
    if (hardErrMsg) {
      visualState = 'error';
    } else if (flowRecActive || unconnSlow || isRetrying || isModelWaiting) {
      visualState = 'slow';
    } else if (isExecuting) {
      visualState = 'running';
    } else if (daemonProblem) {
      visualState = 'error';
    }

    let chipText = '';
    let chipClass = '';
    let dotTitle = '会话状态：就绪';
    let noteHtml = '';
    let noteClass = '';

    if (visualState === 'error') {
      const errDetail = hardErrMsg || daemonProblem || '请求或连接出现异常';
      chipClass = 'is-error';
      if (offlineProblem) {
        chipText = '网络离线';
      } else if (unconnProblem) {
        chipText = '未连接 · ' + fmtWaitDuration(unconnDurSec);
      } else if (apiErrMsg) {
        chipText = '执行报错';
      } else {
        chipText = '后台断连';
      }
      dotTitle = '会话状态：异常 · ' + errDetail;
      noteClass = 'is-visible is-error';
      noteHtml = '<strong>执行异常</strong><span>' + escapeStatusHtml(errDetail) + '</span>';
    } else if (visualState === 'slow') {
      chipClass = 'is-slow';
      if (flowRecActive) {
        chipText = formatFlowRecChip(flowRecovery);
        dotTitle = '会话状态：后台恢复中 · ' + chipText;
        noteClass = 'is-visible';
        noteHtml = '<strong>后台恢复</strong><span>' + escapeStatusHtml(chipText) + '</span>';
      } else if (unconnSlow) {
        chipText = '重连中 · ' + fmtWaitDuration(unconnDurSec);
        dotTitle = '会话状态：等待或重试 · 正在建立会话流连接（已等待 ' + fmtWaitDuration(unconnDurSec) + '）';
        noteClass = 'is-visible';
        noteHtml =
          '<strong>连接同步中</strong><span>已等待 ' +
          escapeStatusHtml(fmtWaitDuration(unconnDurSec)) +
          '，正在恢复会话流</span>';
      } else if (isRetrying) {
        const retryBrief =
          (loadingRetryMatch && loadingRetryMatch[0]) ||
          (st && st.retryReason) ||
          (live && live.execAttempt && live.execMaxAttempts
            ? '第 ' + live.execAttempt + '/' + live.execMaxAttempts + ' 次重试'
            : '正在自动重试模型连接');
        let countdownSuffix = '';
        if (hasProvider && live.execRetryAtMs && live.execRetryAtMs > now) {
          const leftSec = Math.max(1, Math.ceil((live.execRetryAtMs - now) / 1000));
          countdownSuffix = ' · ' + leftSec + 's';
        }
        chipText = '重试连接中' + countdownSuffix;
        dotTitle = '会话状态：等待或重试 · ' + retryBrief;
        noteClass = 'is-visible';
        noteHtml = '<strong>自动重试</strong><span>' + escapeStatusHtml(retryBrief) + '</span>';
      } else {
        const waitStr = fmtWaitDuration(waitDurSec);
        if (effKind === 'compact') {
          chipText = '压缩中 · ' + waitStr;
          dotTitle = '会话状态：等待或重试 · 上下文压缩中（已等待 ' + waitStr + '）';
          noteClass = 'is-visible';
          noteHtml =
            '<strong>正在压缩（' +
            escapeStatusHtml(waitStr) +
            '）</strong><span>' +
            (modelSwitched
              ? '模型切换至 ' + escapeStatusHtml(curModelDisplay) + '，正在重算上下文'
              : '正在折叠长对话历史') +
            '</span>';
        } else if (effKind === 'tool') {
          chipText = '工具等待 · ' + waitStr;
          dotTitle = '会话状态：等待或重试 · 工具执行等待中（已等待 ' + waitStr + '）';
          noteClass = 'is-visible';
          noteHtml =
            '<strong>工具等待（' +
            escapeStatusHtml(waitStr) +
            '）</strong><span>本地命令或子任务尚未返回</span>';
        } else {
          chipText = '首字等待 · ' + waitStr;
          dotTitle = '会话状态：等待或重试 · 等待模型响应（已等待 ' + waitStr + '）';
          noteClass = 'is-visible';
          noteHtml =
            '<strong>等待响应（' +
            escapeStatusHtml(waitStr) +
            '）</strong><span>' +
            (modelSwitched
              ? '已切换至 ' + escapeStatusHtml(curModelDisplay) + '，正在预填充上下文'
              : '后端排队或长上下文预填充中') +
            '</span>';
        }
      }
    } else if (visualState === 'running') {
      if (effKind === 'compact') {
        chipText = '正在压缩...';
        dotTitle = '会话状态：执行中 · 正在压缩上下文历史';
      } else if (effKind === 'tool') {
        chipText = '工具执行中...';
        dotTitle = '会话状态：执行中 · 正在执行工具调用';
      } else {
        chipText = '新步执行中...';
        dotTitle = '会话状态：执行中 · 模型推理与输出中';
      }
    } else if (flowRecDone) {
      chipClass = 'is-recovered';
      chipText = String(flowRecovery.doneText);
      dotTitle = '会话状态：就绪 · ' + chipText;
    } else {
      chipText = '';
      dotTitle = '会话状态：就绪';
    }

    return {
      visualState,
      effKind,
      isExecuting,
      isModelWaiting,
      isRetrying,
      isStreamUnconnected,
      unconnSlow,
      dotTitle,
      chipText,
      chipClass,
      noteHtml,
      noteClass,
      shouldStartWaitTimer: Boolean(isExecuting || isStreamUnconnected)
    };
  }
