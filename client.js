/* dsh-trainer-factory — Client half.
 *
 * Registers a sidebar panel that shows the real workspace state of the Trainer
 * Factory engine: the specs under trainer-factory/specs, the artifacts under
 * trainer-factory/build, and the last saved self-check report. Every value comes
 * from the host half's read-only GET /trainer-factory-state route; nothing here
 * invents data.
 *
 * Registration form follows the Harness Client module contract: one lazy factory
 * whose id equals the package name, `require('react')` from the browser module
 * table, resources registered inside `apply` through `ctx.effect` /
 * `ctx.slots` so unmounting removes them.
 */
window.__ModuleLoader__.load({
  id: 'dsh-trainer-factory',
  factory(require) {
    var React = require('react')
    var h = React.createElement

    var NS = 'trainerFactory'
    var PKG_NAME = 'dsh-trainer-factory'
    var STATE_ROUTE = '/trainer-factory-state'
    var UPDATE_ROUTE = '/trainer-factory-update'
    var CLEAN_ROUTE = '/trainer-factory-clean'
    var PANEL_ID = 'trainer-factory-panel'
    var inject = ['slots', 'locale']

    var DICT = {
      en: {
        'panel.title': 'Trainer factory',
        'panel.subtitle': 'Workspace specs, artifacts, and the last self-check',
        'panel.refresh': 'Refresh',
        'panel.loading': 'Reading workspace state…',
        'panel.errorPrefix': 'Cannot read workspace state:',
        'panel.retry': 'Retry',
        'panel.workspace': 'Workspace',
        'panel.engine': 'Engine',
        'panel.generatedAt': 'Updated',
        'panel.engineMissing': 'engine missing',
        'panel.specs': 'Specs',
        'panel.specsEmpty': 'No spec under trainer-factory/specs yet.',
        'panel.features': 'features',
        'panel.groups': 'groups',
        'panel.specsTruncated': 'Showing the first {n} specs only.',
        'panel.artifacts': 'Artifacts',
        'panel.artifactsEmpty': 'No .ct, .lua, or .exe artifact yet — run action=generate.',
        'panel.artifactsTruncated': 'Showing the newest {n} artifacts only.',
        'panel.artifactsIncomplete': 'This count is a lower bound: deeper folders or the scan quota were not fully covered.',
        'panel.check': 'Self-check',
        'panel.checkEmpty': 'No saved check report yet — run action=check.',
        'panel.verdict': 'Verdict',
        'panel.passed': 'passed',
        'panel.failed': 'failed',
        'panel.skipped': 'skipped',
        'panel.report': 'Report',
        'panel.footer': 'Read-only view. Generate or re-run the check with the trainer_factory tool.',
        'panel.update': 'Plugin update',
        'panel.version': 'Version',
        'panel.updateIdle': 'Not checked yet',
        'panel.updateError': 'Update check failed:',
        'panel.updateAvailable': 'Update available:',
        'panel.updateDone': 'Installed — restart DSH to load:',
        'panel.updateLocalNewer': 'Local build is newer than the remote one:',
        'panel.updateUpToDate': 'Up to date',
        'panel.updateCheck': 'Check for updates',
        'panel.updateInstall': 'Update now',
        'panel.updateWorking': 'Working…',
        'panel.updateFailed': 'Update failed:',
        'panel.clean': 'Clean artifacts',
        'panel.cleaning': 'Cleaning…',
        'panel.cleanDone': 'Removed {n} artifacts, freed {size}.',
        'panel.cleanFailed': 'Clean failed:',
      },
      zh: {
        'panel.title': '训练器工厂',
        'panel.subtitle': '工作区 spec、产物与最近一次自检',
        'panel.refresh': '刷新',
        'panel.loading': '正在读取工作区状态…',
        'panel.errorPrefix': '读取工作区状态失败：',
        'panel.retry': '重试',
        'panel.workspace': '工作区',
        'panel.engine': '引擎',
        'panel.generatedAt': '更新时间',
        'panel.engineMissing': '引擎缺失',
        'panel.specs': 'Spec 列表',
        'panel.specsEmpty': 'trainer-factory/specs 下还没有 spec。',
        'panel.features': '功能',
        'panel.groups': '分组',
        'panel.specsTruncated': '仅显示前 {n} 个 spec。',
        'panel.artifacts': '产物',
        'panel.artifactsEmpty': '还没有 .ct / .lua / .exe 产物 —— 先跑 action=generate。',
        'panel.artifactsTruncated': '仅显示最新的 {n} 个产物。',
        'panel.artifactsIncomplete': '结果不完整：更深目录未扫描或扫描配额已用尽，此计数为下限。',
        'panel.check': '自检',
        'panel.checkEmpty': '还没有自检报告 —— 先跑 action=check。',
        'panel.verdict': '结论',
        'panel.passed': '通过',
        'panel.failed': '失败',
        'panel.skipped': '跳过',
        'panel.report': '报告',
        'panel.footer': '只读视图。生成或重跑自检请调用 trainer_factory 工具。',
        'panel.update': '插件更新',
        'panel.version': '版本',
        'panel.updateIdle': '尚未检查',
        'panel.updateError': '检查更新失败：',
        'panel.updateAvailable': '有新版本：',
        'panel.updateDone': '已安装，重启 DSH 后生效：',
        'panel.updateLocalNewer': '本地版本领先远端：',
        'panel.updateUpToDate': '已是最新',
        'panel.updateCheck': '检查更新',
        'panel.updateInstall': '在线更新',
        'panel.updateWorking': '处理中…',
        'panel.updateFailed': '更新失败：',
        'panel.clean': '一键清理',
        'panel.cleaning': '清理中…',
        'panel.cleanDone': '已清理 {n} 个产物，释放 {size}。',
        'panel.cleanFailed': '清理失败：',
      },
    }

    /* ── formatting helpers ─────────────────────────────────────────────── */

    function formatBytes(bytes) {
      var value = Number(bytes)
      if (!isFinite(value) || value < 0) return '—'
      if (value < 1024) return value + ' B'
      if (value < 1024 * 1024) return (value / 1024).toFixed(1) + ' KB'
      return (value / (1024 * 1024)).toFixed(2) + ' MB'
    }

    function formatTime(iso) {
      if (typeof iso !== 'string' || iso.length < 16) return '—'
      return iso.slice(0, 10) + ' ' + iso.slice(11, 16)
    }

    function fill(template, values) {
      return String(template).replace(/\{(\w+)\}/g, function (whole, key) {
        return Object.prototype.hasOwnProperty.call(values, key) ? String(values[key]) : whole
      })
    }

    function describeUpdate(update, t) {
      if (!update || update.status === 'idle') return t('panel.updateIdle')
      if (update.status === 'error') return t('panel.updateError') + ' ' + (update.error || '')
      if (update.status === 'available') return t('panel.updateAvailable') + ' v' + (update.latestVersion || '?')
      if (update.status === 'updated') return t('panel.updateDone') + ' v' + (update.latestVersion || '?')
      if (update.status === 'local-newer') return t('panel.updateLocalNewer') + ' v' + (update.latestVersion || '?')
      return t('panel.updateUpToDate')
    }

    /* ── component-local styles (theme tokens; every value has a fallback) ─ */

    var CSS = [
      '.tf-panel{box-sizing:border-box;display:flex;flex-direction:column;gap:12px;height:100%;',
      'min-width:0;overflow-y:auto;padding:16px 18px 24px;font-size:13px;line-height:1.5;',
      'color:var(--dsw-alias-label-primary,inherit);background:var(--dsw-alias-bg-module-platform,transparent);}',
      '.tf-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;}',
      '.tf-title{margin:0;font-size:15px;font-weight:600;}',
      '.tf-subtitle{margin:2px 0 0;font-size:12px;opacity:.72;}',
      '.tf-btn{appearance:none;border:1px solid var(--dsw-alias-border-l1,transparent);',
      'background:transparent;color:inherit;font:inherit;font-size:12px;padding:4px 10px;',
      'border-radius:6px;cursor:pointer;}',
      '.tf-btn:disabled{opacity:.55;cursor:default;}',
      '.tf-card{border:1px solid var(--dsw-alias-border-l2,transparent);border-radius:8px;',
      'padding:10px 12px;background:var(--dsw-alias-bg-elevated,transparent);}',
      '.tf-card-title{display:flex;align-items:baseline;gap:8px;font-size:12px;font-weight:600;',
      'text-transform:uppercase;letter-spacing:.04em;opacity:.78;margin-bottom:6px;}',
      '.tf-count{font-weight:400;opacity:.7;}',
      '.tf-row{display:flex;align-items:baseline;gap:8px;padding:3px 0;min-width:0;}',
      '.tf-row+.tf-row{border-top:1px solid var(--dsw-alias-border-l2,transparent);}',
      '.tf-mono{font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace);',
      'font-variant-numeric:tabular-nums;font-size:12px;}',
      '.tf-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
      '.tf-path{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;opacity:.78;}',
      '.tf-tag{flex:0 0 auto;font-size:11px;text-transform:uppercase;opacity:.8;',
      'border:1px solid var(--dsw-alias-border-l1,transparent);border-radius:4px;padding:0 5px;}',
      '.tf-meta{flex:0 0 auto;margin-left:auto;opacity:.72;font-size:12px;}',
      '.tf-empty{margin:0;font-size:12px;opacity:.7;}',
      '.tf-note{margin:6px 0 0;font-size:11px;opacity:.65;}',
      '.tf-verdict{font-weight:600;}',
      '.tf-error{margin:0;font-size:12px;color:inherit;opacity:.9;}',
      '.tf-foot{margin:0;font-size:11px;opacity:.6;}',
      '.tf-actions{display:flex;gap:8px;flex-wrap:wrap;margin-top:8px;}',
    ].join('')

    /* ── presentational pieces ──────────────────────────────────────────── */

    function StyleTag() {
      return h('style', null, CSS)
    }

    function Card(props) {
      return h('section', { className: 'tf-card' },
        h('div', { className: 'tf-card-title' },
          h('span', null, props.title),
          props.count === undefined ? null : h('span', { className: 'tf-count' }, String(props.count)),
        ),
        props.children,
      )
    }

    function EmptyLine(props) {
      return h('p', { className: 'tf-empty' }, props.text)
    }

    function SpecRows(props) {
      var t = props.t
      var specs = props.specs
      if (!specs || !specs.items || specs.items.length === 0) {
        return h(EmptyLine, { text: t('panel.specsEmpty') })
      }
      var rows = specs.items.map(function (spec) {
        var meta = []
        if (typeof spec.features === 'number') meta.push(spec.features + ' ' + t('panel.features'))
        if (typeof spec.groups === 'number') meta.push(spec.groups + ' ' + t('panel.groups'))
        return h('div', { className: 'tf-row', key: spec.path || spec.name, title: spec.path },
          h('span', { className: 'tf-name' }, spec.name),
          spec.trainerName ? h('span', { className: 'tf-path' }, spec.trainerName) : null,
          h('span', { className: 'tf-meta tf-mono' }, meta.join(' · ')),
          spec.error ? h('span', { className: 'tf-tag' }, '!') : null,
        )
      })
      return h('div', null,
        rows,
        specs.truncated ? h('p', { className: 'tf-note' }, fill(t('panel.specsTruncated'), { n: specs.items.length })) : null,
      )
    }

    function ArtifactRows(props) {
      var t = props.t
      var artifacts = props.artifacts
      if (!artifacts || !artifacts.items || artifacts.items.length === 0) {
        return h(EmptyLine, { text: t('panel.artifactsEmpty') })
      }
      var rows = artifacts.items.map(function (item) {
        return h('div', { className: 'tf-row', key: item.path, title: item.path },
          h('span', { className: 'tf-tag' }, item.format),
          h('span', { className: 'tf-path tf-mono' }, item.path),
          h('span', { className: 'tf-meta tf-mono' }, formatBytes(item.bytes) + ' · ' + formatTime(item.modifiedAt)),
        )
      })
      return h('div', null,
        rows,
        artifacts.truncated
          ? h('p', { className: 'tf-note' }, fill(t('panel.artifactsTruncated'), { n: artifacts.items.length }))
          : null,
        artifacts.incomplete ? h('p', { className: 'tf-note' }, t('panel.artifactsIncomplete')) : null,
      )
    }

    function CheckBody(props) {
      var t = props.t
      var check = props.check
      if (!check || !check.present) {
        return h(EmptyLine, { text: t('panel.checkEmpty') })
      }
      var counts = []
      if (typeof check.passed === 'number') counts.push(check.passed + ' ' + t('panel.passed'))
      if (typeof check.failed === 'number') counts.push(check.failed + ' ' + t('panel.failed'))
      if (typeof check.skipped === 'number') counts.push(check.skipped + ' ' + t('panel.skipped'))
      return h('div', null,
        h('div', { className: 'tf-row' },
          h('span', { className: 'tf-verdict' }, check.verdict || '—'),
          h('span', { className: 'tf-meta tf-mono' }, counts.join(' · ')),
        ),
        h('div', { className: 'tf-row' },
          h('span', { className: 'tf-path tf-mono' }, check.path),
          h('span', { className: 'tf-meta tf-mono' }, formatBytes(check.bytes) + ' · ' + formatTime(check.modifiedAt)),
        ),
        check.sections && check.sections.length > 0
          ? h('p', { className: 'tf-note' }, check.sections.join(' · '))
          : null,
      )
    }

    /* ── the panel ─────────────────────────────────────────────────────── */

    function TrainerFactoryPanel(props) {
      var t = props.t
      var state = React.useState({ status: 'loading' })
      var view = state[0]
      var setView = state[1]
      var mounted = React.useRef(true)
      var activeRef = React.useRef(null)
      var updateState = React.useState({ busy: false, message: '' })
      var updateView = updateState[0]
      var setUpdate = updateState[1]
      var cleanState = React.useState({ busy: false, message: '' })
      var cleanView = cleanState[0]
      var setClean = cleanState[1]

      var load = React.useCallback(function (signal) {
        setView({ status: 'loading' })
        if (typeof fetch !== 'function') {
          setView({ status: 'error', message: 'fetch unavailable' })
          return
        }
        /* A manual refresh has to cancel the previous in-flight read, and only a
         * real AbortSignal may reach fetch: a click handler used to pass its event
         * object here, which made fetch throw before any state changed. */
        if (activeRef.current && typeof activeRef.current.abort === 'function') {
          try {
            activeRef.current.abort()
          } catch (error) {
            /* an already-settled request cannot be aborted */
          }
        }
        var controller = typeof AbortController === 'function' ? new AbortController() : null
        activeRef.current = controller
        var usable = typeof AbortSignal === 'function' && signal instanceof AbortSignal
          ? signal
          : controller
            ? controller.signal
            : undefined
        fetch(STATE_ROUTE, {
          method: 'GET',
          headers: { accept: 'application/json' },
          cache: 'no-store',
          signal: usable,
        })
          .then(function (response) {
            if (!response.ok) throw new Error('HTTP ' + response.status)
            return response.json()
          })
          .then(function (data) {
            if (!mounted.current) return
            if (!data || data.ok !== true) {
              setView({ status: 'error', message: (data && data.error) || 'unexpected payload' })
              return
            }
            setView({ status: 'ok', data: data })
          })
          .catch(function (error) {
            if (error && error.name === 'AbortError') return
            if (!mounted.current) return
            setView({ status: 'error', message: String((error && error.message) || error) })
          })
      }, [])

      React.useEffect(function () {
        mounted.current = true
        load()
        return function () {
          mounted.current = false
          if (activeRef.current && typeof activeRef.current.abort === 'function') {
            try {
              activeRef.current.abort()
            } catch (error) {
              /* an already-finished request cannot be aborted */
            }
          }
        }
      }, [load])

      var runUpdate = React.useCallback(function (mode) {
        if (typeof fetch !== 'function') {
          setUpdate({ busy: false, message: t('panel.updateFailed') + ' fetch unavailable' })
          return
        }
        setUpdate({ busy: true, message: '' })
        fetch(UPDATE_ROUTE, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({ mode: mode }),
        })
          .then(function (response) {
            return response.json().then(function (payload) {
              return { ok: response.ok, payload: payload }
            })
          })
          .then(function (result) {
            if (!mounted.current) return
            var payload = result.payload || {}
            if (!result.ok || payload.status !== 'ok') {
              var detail = payload.errors && payload.errors[0] ? payload.errors[0].message : 'HTTP error'
              setUpdate({ busy: false, message: t('panel.updateFailed') + ' ' + detail })
            } else if (payload.updated === true) {
              setUpdate({ busy: false, message: t('panel.updateDone') + ' v' + (payload.toVersion || payload.latestVersion || '?') })
            } else if (payload.updateAvailable === true) {
              setUpdate({ busy: false, message: t('panel.updateAvailable') + ' v' + (payload.latestVersion || '?') })
            } else if (payload.localNewer === true) {
              setUpdate({ busy: false, message: t('panel.updateLocalNewer') + ' v' + (payload.latestVersion || '?') })
            } else {
              setUpdate({ busy: false, message: t('panel.updateUpToDate') })
            }
            load()
          })
          .catch(function (error) {
            if (!mounted.current) return
            setUpdate({ busy: false, message: t('panel.updateFailed') + ' ' + String((error && error.message) || error) })
          })
      }, [load, t])

      var runClean = React.useCallback(function () {
        if (typeof fetch !== 'function') {
          setClean({ busy: false, message: t('panel.cleanFailed') + ' fetch unavailable' })
          return
        }
        setClean({ busy: true, message: '' })
        fetch(CLEAN_ROUTE, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: '{}',
        })
          .then(function (response) {
            return response.json().then(function (payload) {
              return { ok: response.ok, payload: payload }
            })
          })
          .then(function (result) {
            if (!mounted.current) return
            var payload = result.payload || {}
            if (!result.ok || payload.status !== 'ok') {
              var detail = ''
              if (payload.failures && payload.failures[0]) detail = payload.failures[0].message
              else if (payload.errors && payload.errors[0]) detail = payload.errors[0].message
              else detail = 'HTTP error'
              setClean({ busy: false, message: t('panel.cleanFailed') + ' ' + detail })
            } else {
              setClean({
                busy: false,
                message: fill(t('panel.cleanDone'), {
                  n: payload.removed || 0,
                  size: formatBytes(payload.freedBytes || 0),
                }),
              })
            }
            load()
          })
          .catch(function (error) {
            if (!mounted.current) return
            setClean({ busy: false, message: t('panel.cleanFailed') + ' ' + String((error && error.message) || error) })
          })
      }, [load, t])

      var data = view.status === 'ok' ? view.data : null

      return h('div', { className: 'tf-panel' },
        h(StyleTag, null),
        h('header', { className: 'tf-head' },
          h('div', null,
            h('h2', { className: 'tf-title' }, t('panel.title')),
            h('p', { className: 'tf-subtitle' }, t('panel.subtitle')),
          ),
          h('button', {
            type: 'button',
            className: 'tf-btn',
            onClick: function () { load() },
            disabled: view.status === 'loading',
          }, view.status === 'loading' ? t('panel.loading') : t('panel.refresh')),
        ),

        view.status === 'error'
          ? h(Card, { title: t('panel.errorPrefix') },
            h('p', { className: 'tf-error' }, String(view.message)),
            h('button', { type: 'button', className: 'tf-btn', onClick: function () { load() } }, t('panel.retry')),
          )
          : null,

        data
          ? h('div', { className: 'tf-row tf-mono' },
            h('span', { className: 'tf-path' }, t('panel.workspace') + ': ' + data.workspace),
            h('span', { className: 'tf-meta' }, t('panel.generatedAt') + ' ' + formatTime(data.generatedAt)),
          )
          : null,

        data
          ? h('div', { className: 'tf-row tf-mono' },
            h('span', { className: 'tf-path' }, t('panel.engine') + ': ' + data.engineDir),
            h('span', { className: 'tf-meta' }, data.enginePresent ? '' : t('panel.engineMissing')),
          )
          : null,

        data
          ? h(Card, { title: t('panel.update') },
            h('div', { className: 'tf-row tf-mono' },
              h('span', { className: 'tf-path' }, t('panel.version') + ': ' + (data.version || '—')),
              h('span', { className: 'tf-meta' }, describeUpdate(data.update, t)),
            ),
            h('div', { className: 'tf-actions' },
              h('button', {
                type: 'button',
                className: 'tf-btn',
                disabled: updateView.busy,
                onClick: function () { runUpdate('check') },
              }, updateView.busy ? t('panel.updateWorking') : t('panel.updateCheck')),
              h('button', {
                type: 'button',
                className: 'tf-btn',
                disabled: updateView.busy,
                onClick: function () { runUpdate('install') },
              }, t('panel.updateInstall')),
            ),
            updateView.message ? h('p', { className: 'tf-note' }, updateView.message) : null,
          )
          : null,

        data
          ? h(Card, { title: t('panel.specs'), count: data.specs ? data.specs.count : 0 },
            h(SpecRows, { t: t, specs: data.specs }))
          : null,

        data
          ? h(Card, { title: t('panel.artifacts'), count: data.artifacts ? data.artifacts.count : 0 },
            h(ArtifactRows, { t: t, artifacts: data.artifacts }),
            h('div', { className: 'tf-actions' },
              h('button', {
                type: 'button',
                className: 'tf-btn',
                disabled: cleanView.busy || !(data.artifacts && data.artifacts.count > 0),
                onClick: function () { runClean() },
              }, cleanView.busy ? t('panel.cleaning') : t('panel.clean')),
            ),
            cleanView.message ? h('p', { className: 'tf-note' }, cleanView.message) : null)
          : null,

        data
          ? h(Card, { title: t('panel.check') }, h(CheckBody, { t: t, check: data.check }))
          : null,

        h('p', { className: 'tf-foot' }, t('panel.footer')),
      )
    }

    /* The sidebar entry itself: a small monogram, themed by currentColor. */
    function TrainerFactoryIcon() {
      return h('svg', {
        width: 16, height: 16, viewBox: '0 0 16 16',
        fill: 'currentColor', 'aria-hidden': true,
      }, h('path', {
        d: 'M2 13V3h2.1v8H8V3h2.1v8H14v2H2zm4.6-5.4h2.8v1.7H6.6V7.6z',
      }))
    }

    /* ── lifecycle ─────────────────────────────────────────────────────── */

    function apply(ctx) {
      ctx.effect(
        function () { return ctx.locale.register(NS, { en: DICT.en, zh: DICT.zh }) },
        'trainer-factory: panel dictionaries',
      )

      var t = typeof ctx.locale.bind === 'function'
        ? ctx.locale.bind(NS)
        : function (key) { return DICT.en[key] || key }

      ctx.slots.inject('sidebar.panellist', function () {
        return ctx.slots.register(
          { name: 'sidebar.panellist', id: PANEL_ID, order: 60, label: function () { return t('panel.title') } },
          TrainerFactoryIcon,
        )
      })

      ctx.slots.inject('main', function () {
        return ctx.slots.register(
          { name: 'main', key: PANEL_ID, locale: NS },
          function (props) { return h(TrainerFactoryPanel, Object.assign({}, props, { t: t })) },
        )
      })
    }

    var api = {
      name: PKG_NAME,
      inject: inject,
      apply: apply,
    }

    /* Development-only hook: a page that sets this flag before the module loads
     * gets the pieces a local harness needs. A normal page never sees it, so the
     * production module surface stays name/inject/apply. */
    if (typeof window !== 'undefined' && window.__TRAINER_FACTORY_DEV__ === true) {
      api.__dev = {
        TrainerFactoryPanel: TrainerFactoryPanel,
        SpecRows: SpecRows,
        ArtifactRows: ArtifactRows,
        CheckBody: CheckBody,
        DICT: DICT,
        formatBytes: formatBytes,
        fill: fill,
        describeUpdate: describeUpdate,
      }
    }

    return api
  },
})
