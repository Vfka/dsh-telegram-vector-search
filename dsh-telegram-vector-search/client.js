/**
 * Browser half of the Telegram Vector Search bundle.
 *
 * Settings section for importing Telegram exports, tracking jobs, managing
 * chats and configuring embeddings. All application logic lives in the Host
 * service; this module only renders state and calls the authenticated routes.
 */
window.__ModuleLoader__.load({
  id: '@vfka/dsh-telegram-vector-search',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useRef, useState } = React

    const NS = 'telegramArchive'

    const en = {
      nav: 'Telegram Vector Search',
      heading: 'Telegram Vector Search',
      refresh: 'Refresh',
      chatsTitle: 'Imported chats',
      noChats: 'No chats imported yet.',
      colMessages: 'messages',
      colLast: 'last message',
      colIndex: 'vector index',
      indexExact: 'exact scan (no index)',
      indexIvf: 'IVF-PQ',
      indexMissing: 'Lance table missing',
      indexUnindexed: 'unindexed',
      indexError: 'index unavailable',
      update: 'Update',
      reembed: 'Re-embed',
      rebuild: 'Rebuild index',
      remove: 'Delete',
      confirmDelete: 'Delete this chat and its vectors?',
      importTitle: 'Import a Telegram export',
      fileChoose: 'Choose export JSON',
      sourceLabel: 'Chat in the export',
      sourcePlaceholder: 'Select a chat',
      mnemonicLabel: 'Mnemonic',
      mnemonicPlaceholder: 'chat-name',
      importStart: 'Start import',
      jobTitle: 'Current operation',
      cancelJob: 'Cancel',
      phase_queued: 'queued',
      phase_running: 'running',
      phase_import: 'importing messages',
      phase_embed: 'embedding chunks',
      phase_finalize: 'finalizing',
      phase_done: 'done',
      phase_failed: 'failed',
      phase_cancelled: 'cancelled',
      phase_cancelling: 'cancelling',
      processed: 'processed',
      embedded: 'vectors',
      tokens: 'tokens',
      settingsTitle: 'Embedding settings',
      baseUrl: 'API base URL',
      model: 'Model',
      dimensions: 'Vector dimensions',
      queryInstruction: 'Query instruction',
      batchSize: 'Batch size',
      concurrency: 'Concurrent requests',
      apiKey: 'API key',
      apiKeyConfigured: 'configured',
      apiKeyNotConfigured: 'not configured',
      save: 'Save',
      saving: 'Saving…',
      check: 'Check',
      checking: 'Checking…',
      clearKey: 'Clear key',
      checkResult: 'Embedding endpoint answered',
      settingsSaved: 'Settings saved',
      lanceWarning: 'LanceDB is unavailable',
      retry: 'Retry',
      errorTitle: 'Operation failed',
      sourceMismatch: 'No matching chat in this export',
      jobDone: 'Operation finished',
      genericError: 'Request failed',
      activityTitle: 'Archive activity',
      activityExpand: 'Show details',
      activityCollapse: 'Hide details',
      activityDismiss: 'Hide activity',
      activityIndex: 'Index',
      activityRows: 'rows',
      activityElapsed: 'elapsed',
      activityLoadError: 'Could not load activity',
      activityCancelError: 'Could not cancel the operation',
      jobType_import: 'Import',
      jobType_reembed: 'Re-embed',
      jobType_rebuild: 'Rebuild index',
      jobType_delete: 'Delete',
      phase_index: 'building index',
      phase_optimize: 'optimizing index',
      phase_verify: 'verifying index',
    }
    const zh = {
      nav: 'Telegram Vector Search',
      heading: 'Telegram Vector Search',
      refresh: '刷新',
      chatsTitle: '已导入聊天',
      noChats: '尚未导入聊天。',
      colMessages: '消息',
      colLast: '最后消息',
      colIndex: '向量索引',
      indexExact: '精确扫描（无索引）',
      indexIvf: 'IVF-PQ',
      indexMissing: 'Lance 表缺失',
      indexUnindexed: '未索引',
      indexError: '索引不可用',
      update: '更新',
      reembed: '重新嵌入',
      rebuild: '重建索引',
      remove: '删除',
      confirmDelete: '删除此聊天及其向量？',
      importTitle: '导入 Telegram 导出',
      fileChoose: '选择导出 JSON',
      sourceLabel: '导出中的聊天',
      sourcePlaceholder: '选择聊天',
      mnemonicLabel: '助记名',
      mnemonicPlaceholder: 'chat-name',
      importStart: '开始导入',
      jobTitle: '当前操作',
      cancelJob: '取消',
      phase_queued: '排队中',
      phase_running: '运行中',
      phase_import: '导入消息',
      phase_embed: '嵌入分块',
      phase_finalize: '收尾',
      phase_done: '完成',
      phase_failed: '失败',
      phase_cancelled: '已取消',
      phase_cancelling: '取消中',
      processed: '已处理',
      embedded: '向量',
      tokens: '令牌',
      settingsTitle: '嵌入设置',
      baseUrl: 'API 基础 URL',
      model: '模型',
      dimensions: '向量维度',
      queryInstruction: '查询指令',
      batchSize: '批量大小',
      concurrency: '并发请求数',
      apiKey: 'API 密钥',
      apiKeyConfigured: '已配置',
      apiKeyNotConfigured: '未配置',
      save: '保存',
      saving: '保存中…',
      check: '检查',
      checking: '检查中…',
      clearKey: '清除密钥',
      checkResult: '嵌入端点已响应',
      settingsSaved: '设置已保存',
      lanceWarning: 'LanceDB 不可用',
      retry: '重试',
      errorTitle: '操作失败',
      sourceMismatch: '此导出中没有匹配的聊天',
      jobDone: '操作完成',
      genericError: '请求失败',
      activityTitle: '存档操作',
      activityExpand: '显示详情',
      activityCollapse: '隐藏详情',
      activityDismiss: '隐藏操作栏',
      activityIndex: '索引',
      activityRows: '行',
      activityElapsed: '已用时间',
      activityLoadError: '无法加载操作状态',
      activityCancelError: '无法取消操作',
      jobType_import: '导入',
      jobType_reembed: '重新嵌入',
      jobType_rebuild: '重建索引',
      jobType_delete: '删除',
      phase_index: '构建索引',
      phase_optimize: '优化索引',
      phase_verify: '校验索引',
    }
    const ru = {
      nav: 'Telegram Vector Search',
      heading: 'Telegram Vector Search',
      refresh: 'Обновить',
      chatsTitle: 'Импортированные чаты',
      noChats: 'Чатов пока нет.',
      colMessages: 'сообщений',
      colLast: 'последнее сообщение',
      colIndex: 'векторный индекс',
      indexExact: 'точный скан (без индекса)',
      indexIvf: 'IVF-PQ',
      indexMissing: 'таблица Lance отсутствует',
      indexUnindexed: 'не проиндексировано',
      indexError: 'индекс недоступен',
      update: 'Обновить',
      reembed: 'Переэмбеддить',
      rebuild: 'Пересобрать индекс',
      remove: 'Удалить',
      confirmDelete: 'Удалить чат и его векторы?',
      importTitle: 'Импорт выгрузки Telegram',
      fileChoose: 'Выбрать JSON выгрузки',
      sourceLabel: 'Чат в выгрузке',
      sourcePlaceholder: 'Выберите чат',
      mnemonicLabel: 'Мнемоника',
      mnemonicPlaceholder: 'chat-name',
      importStart: 'Начать импорт',
      jobTitle: 'Текущая операция',
      cancelJob: 'Отменить',
      phase_queued: 'в очереди',
      phase_running: 'выполняется',
      phase_import: 'импорт сообщений',
      phase_embed: 'эмбеддинги',
      phase_finalize: 'завершение',
      phase_done: 'готово',
      phase_failed: 'ошибка',
      phase_cancelled: 'отменено',
      phase_cancelling: 'отмена…',
      processed: 'обработано',
      embedded: 'векторов',
      tokens: 'токенов',
      settingsTitle: 'Настройки эмбеддингов',
      baseUrl: 'Базовый URL API',
      model: 'Модель',
      dimensions: 'Размерность вектора',
      queryInstruction: 'Инструкция запроса',
      batchSize: 'Размер батча',
      concurrency: 'Параллельных запросов',
      apiKey: 'API-ключ',
      apiKeyConfigured: 'задан',
      apiKeyNotConfigured: 'не задан',
      save: 'Сохранить',
      saving: 'Сохранение…',
      check: 'Проверить',
      checking: 'Проверка…',
      clearKey: 'Очистить ключ',
      checkResult: 'Эндпоинт эмбеддингов ответил',
      settingsSaved: 'Настройки сохранены',
      lanceWarning: 'LanceDB недоступна',
      retry: 'Повторить',
      errorTitle: 'Операция не выполнена',
      sourceMismatch: 'В выгрузке нет подходящего чата',
      jobDone: 'Операция завершена',
      genericError: 'Запрос не выполнен',
      activityTitle: 'Операции архива',
      activityExpand: 'Показать подробности',
      activityCollapse: 'Свернуть подробности',
      activityDismiss: 'Скрыть панель',
      activityIndex: 'Индекс',
      activityRows: 'строк',
      activityElapsed: 'прошло',
      activityLoadError: 'Не удалось загрузить состояние операций',
      activityCancelError: 'Не удалось отменить операцию',
      jobType_import: 'Импорт',
      jobType_reembed: 'Переэмбеддинг',
      jobType_rebuild: 'Пересборка индекса',
      jobType_delete: 'Удаление',
      phase_index: 'построение индекса',
      phase_optimize: 'оптимизация индекса',
      phase_verify: 'проверка индекса',
    }

    async function api(path, options = {}) {
      const response = await fetch(path, { credentials: 'same-origin', ...options })
      let body = null
      try {
        body = await response.json()
      } catch {
        throw new Error(`${response.status} ${response.statusText || 'Invalid response'}`)
      }
      if (!response.ok || body?.ok === false) {
        throw new Error(body?.error?.message || `${response.status} ${response.statusText}`)
      }
      return body
    }

    function formatDate(seconds) {
      if (seconds === null || seconds === undefined) return '—'
      const date = new Date(Number(seconds) * 1000)
      if (Number.isNaN(date.getTime())) return '—'
      return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(date)
    }

    function formatBytes(bytes) {
      const value = Number(bytes)
      if (!Number.isFinite(value) || value <= 0) return ''
      if (value < 1024) return `${value} B`
      if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`
      if (value < 1024 * 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MB`
      return `${(value / 1024 / 1024 / 1024).toFixed(2)} GB`
    }

    const ACTIVE_JOB_STATUSES = ['queued', 'running']
    const ACTIVITY_POLL_MS = 1000
    const ACTIVITY_EXPANDED_KEY = 'tg-archive:activity:expanded'

    function isActiveJob(job) {
      return job !== null && job !== undefined && ACTIVE_JOB_STATUSES.includes(job.status)
    }

    function isTerminalJob(job) {
      return job !== null && job !== undefined &&
        ['done', 'failed', 'cancelled'].includes(job.status)
    }

    function formatCount(value) {
      const number = Number(value)
      if (!Number.isFinite(number)) return '0'
      return new Intl.NumberFormat().format(number)
    }

    function formatDuration(ms) {
      const total = Math.max(0, Math.floor(Number(ms) / 1000))
      if (!Number.isFinite(total)) return '0:00'
      const hours = Math.floor(total / 3600)
      const minutes = Math.floor((total % 3600) / 60)
      const seconds = total % 60
      if (hours > 0) {
        return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
      }
      return `${minutes}:${String(seconds).padStart(2, '0')}`
    }

    function jobTypeText(job, t) {
      return t(`jobType_${job.type}`) || job.type
    }

    function jobPhaseText(job, t) {
      return t(`phase_${job.phase}`) || job.phase || job.status
    }

    function jobTarget(job) {
      const meta = job?.meta ?? {}
      return meta.mnemonic || meta.chatKey || job?.result?.mnemonic || ''
    }

    function jobProgressPercent(job) {
      if (job === null || job === undefined) return null
      if (job.phase !== 'import' && job.phase !== 'embed') return null
      if (!(Number(job.total) > 0)) return null
      return Math.max(0, Math.min(100, Math.round((Number(job.processed) / Number(job.total)) * 100)))
    }

    function jobMetricParts(job, t) {
      const parts = []
      if (job.type !== 'rebuild' && Number(job.total) > 0) {
        parts.push(`${t('processed')}: ${formatCount(job.processed)}/${formatCount(job.total)}`)
      }
      if (Number(job.embedded) > 0) {
        parts.push(`${t('embedded')}: ${formatCount(job.embedded)}`)
      }
      if (Number(job.tokens) > 0) {
        parts.push(`${t('tokens')}: ${formatCount(job.tokens)}`)
      }
      if (job.type === 'rebuild' && Number(job.total) > 0) {
        parts.push(`${t('activityRows')}: ${formatCount(job.total)}`)
      }
      return parts
    }

    function jobElapsed(job) {
      const startedAt = Number(job?.startedAt ?? job?.createdAt ?? NaN)
      if (!Number.isFinite(startedAt)) return ''
      const finishedAt = Number(job?.finishedAt ?? NaN)
      const end = Number.isFinite(finishedAt) ? finishedAt : Date.now()
      return formatDuration(Math.max(0, end - startedAt))
    }

    function readActivityExpanded() {
      try {
        return window.localStorage.getItem(ACTIVITY_EXPANDED_KEY) === '1'
      } catch {
        return false
      }
    }

    function saveActivityExpanded(expanded) {
      try {
        window.localStorage.setItem(ACTIVITY_EXPANDED_KEY, expanded ? '1' : '0')
      } catch {
        // A blocked localStorage must not break the activity bar.
      }
    }

    function createActivityStore() {
      let snapshot = {
        jobs: [],
        engagedIds: [],
        focusedId: null,
        error: null,
        loaded: false,
      }
      const listeners = new Set()
      let timer = null
      let inFlight = null

      const emit = () => {
        for (const listener of [...listeners]) listener(snapshot)
      }
      const setSnapshot = (patch) => {
        snapshot = { ...snapshot, ...patch }
        emit()
      }
      const hasActive = () => snapshot.jobs.some(isActiveJob)
      const isHidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden'

      let refresh
      function schedule() {
        if (timer !== null) {
          clearTimeout(timer)
          timer = null
        }
        if (!hasActive() || isHidden()) return
        timer = setTimeout(() => {
          timer = null
          void refresh()
        }, ACTIVITY_POLL_MS)
      }

      refresh = async () => {
        if (inFlight !== null) return inFlight
        inFlight = (async () => {
          try {
            const result = await api('/api/tg-archive/jobs')
            const incoming = Array.isArray(result.jobs) ? result.jobs : []
            const known = new Set(incoming.map((job) => job.id))
            const engaged = new Set(snapshot.engagedIds)
            for (const job of incoming) {
              if (isActiveJob(job)) engaged.add(job.id)
            }
            for (const id of [...engaged]) {
              if (!known.has(id)) engaged.delete(id)
            }
            let focusedId = snapshot.focusedId
            if (focusedId !== null) {
              const focused = incoming.find((job) => job.id === focusedId)
              if (focused === undefined || !isActiveJob(focused)) focusedId = null
            }
            if (focusedId === null) {
              const active = incoming.find(isActiveJob)
              if (active !== undefined) focusedId = active.id
            }
            setSnapshot({
              jobs: incoming,
              engagedIds: [...engaged],
              focusedId,
              error: null,
              loaded: true,
            })
          } catch (caught) {
            setSnapshot({ error: caught.message, loaded: true })
          } finally {
            inFlight = null
            schedule()
          }
        })()
        return inFlight
      }

      const onFocus = () => {
        void refresh()
      }
      const onVisibility = () => {
        if (isHidden()) schedule()
        else void refresh()
      }

      const subscribe = (listener) => {
        listeners.add(listener)
        if (listeners.size === 1) {
          if (typeof window !== 'undefined') window.addEventListener('focus', onFocus)
          if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)
          void refresh()
        }
        return () => {
          listeners.delete(listener)
          if (listeners.size === 0) {
            if (typeof window !== 'undefined') window.removeEventListener('focus', onFocus)
            if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility)
            if (timer !== null) {
              clearTimeout(timer)
              timer = null
            }
          }
        }
      }

      const track = (jobId, initialJob = null) => {
        if (typeof jobId !== 'string' || jobId === '') return
        const engaged = new Set(snapshot.engagedIds)
        engaged.add(jobId)
        let jobs = snapshot.jobs
        if (initialJob !== null && typeof initialJob === 'object') {
          jobs = [initialJob, ...jobs.filter((job) => job.id !== jobId)]
        }
        setSnapshot({
          jobs,
          engagedIds: [...engaged],
          focusedId: jobId,
          error: null,
        })
        void refresh()
      }

      const dismiss = (jobId) => {
        setSnapshot({
          engagedIds: snapshot.engagedIds.filter((id) => id !== jobId),
        })
      }

      return {
        getState: () => snapshot,
        subscribe,
        refresh,
        track,
        dismiss,
      }
    }

    const activityStore = createActivityStore()

    function useActivityState() {
      const [state, setState] = useState(() => activityStore.getState())
      useEffect(() => activityStore.subscribe(setState), [])
      return state
    }

    const styles = {
      section: { display: 'flex', flexDirection: 'column', gap: 16, padding: '4px 0', maxWidth: 960 },
      heading: { margin: 0, fontSize: 18, fontWeight: 600, lineHeight: '24px', color: 'var(--dsw-alias-label-primary)' },
      card: {
        display: 'flex', flexDirection: 'column', gap: 12, padding: 16,
        border: '.5px solid var(--dsw-alias-border-l2)',
        borderRadius: 'var(--dsw-radius-md, 8px)',
        background: 'var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-module-platform))',
      },
      cardTitle: { margin: 0, fontSize: 15, fontWeight: 600, color: 'var(--dsw-alias-label-primary)' },
      row: { display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' },
      between: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 },
      muted: { margin: 0, fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-label-secondary)' },
      subtle: { fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-label-tertiary)' },
      button: {
        height: 30, padding: '0 10px', fontSize: 13, cursor: 'pointer',
        border: '.5px solid var(--dsw-alias-border-l2)',
        borderRadius: 'var(--dsw-radius-md, 8px)',
        background: 'var(--dsw-alias-bg-module-platform)',
        color: 'var(--dsw-alias-label-primary)',
      },
      primary: {
        height: 30, padding: '0 12px', fontSize: 13, cursor: 'pointer',
        border: '.5px solid var(--dsw-alias-button-primary-fill)',
        borderRadius: 'var(--dsw-radius-md, 8px)',
        background: 'var(--dsw-alias-button-primary-fill)',
        color: 'var(--dsw-alias-label-primary-foreground)',
      },
      input: {
        boxSizing: 'border-box', width: '100%', height: 30, padding: '0 8px', fontSize: 13,
        border: '.5px solid var(--dsw-alias-border-l2)',
        borderRadius: 'var(--dsw-radius-md, 8px)',
        background: 'var(--dsw-alias-bg-layer-1, var(--dsw-alias-bg-module-platform))',
        color: 'var(--dsw-alias-label-primary)',
      },
      textarea: {
        boxSizing: 'border-box', width: '100%', minHeight: 64, padding: '6px 8px', fontSize: 13,
        resize: 'vertical',
        border: '.5px solid var(--dsw-alias-border-l2)',
        borderRadius: 'var(--dsw-radius-md, 8px)',
        background: 'var(--dsw-alias-bg-layer-1, var(--dsw-alias-bg-module-platform))',
        color: 'var(--dsw-alias-label-primary)',
      },
      error: {
        padding: '8px 10px', fontSize: 13, lineHeight: '18px',
        border: '.5px solid var(--dsw-alias-state-error-primary)',
        borderRadius: 'var(--dsw-radius-md, 8px)',
        color: 'var(--dsw-alias-state-error-primary)',
        background: 'var(--dsw-alias-bg-module-platform)',
        whiteSpace: 'pre-wrap', wordBreak: 'break-word',
      },
      notice: {
        padding: '8px 10px', fontSize: 13, lineHeight: '18px',
        border: '.5px solid var(--dsw-alias-state-success-primary)',
        borderRadius: 'var(--dsw-radius-md, 8px)',
        color: 'var(--dsw-alias-state-success-primary)',
        background: 'var(--dsw-alias-bg-module-platform)',
      },
      chatRow: {
        display: 'flex', gap: 12, alignItems: 'flex-start', justifyContent: 'space-between',
        padding: '10px 0', borderTop: '.5px solid var(--dsw-alias-border-l2)',
      },
      progressOuter: {
        height: 6, width: '100%', overflow: 'hidden',
        borderRadius: 999, background: 'var(--dsw-alias-border-l2)',
      },
      progressInner: {
        height: '100%', borderRadius: 999,
        background: 'var(--dsw-alias-button-primary-fill)',
        transition: 'width .2s ease',
      },
      field: { display: 'flex', flexDirection: 'column', gap: 4 },
      settingsField: { minWidth: 180, flex: '1 1 220px' },
      label: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' },
      select: {
        boxSizing: 'border-box', width: '100%', height: 30, padding: '0 8px', fontSize: 13,
        border: '.5px solid var(--dsw-alias-border-l2)',
        borderRadius: 'var(--dsw-radius-md, 8px)',
        background: 'var(--dsw-alias-bg-layer-1, var(--dsw-alias-bg-module-platform))',
        color: 'var(--dsw-alias-label-primary)',
      },
      pre: {
        margin: 0, padding: 8, fontSize: 12, lineHeight: '18px', overflowX: 'auto',
        border: '.5px solid var(--dsw-alias-border-l2)',
        borderRadius: 'var(--dsw-radius-md, 8px)',
        background: 'var(--dsw-alias-bg-module-platform)',
        color: 'var(--dsw-alias-label-secondary)',
      },
    }

    const activityStyles = {
      root: {
        borderTop: '.5px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-module-platform))',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: 12,
      },
      inner: { maxWidth: 1200, margin: '0 auto', padding: '0 12px' },
      header: { display: 'flex', alignItems: 'center', gap: 8, minHeight: 36 },
      toggle: {
        flex: '1 1 auto', minWidth: 0, display: 'flex', alignItems: 'center', gap: 8,
        padding: '8px 0', border: 0, background: 'transparent', color: 'inherit',
        cursor: 'pointer', textAlign: 'left', fontSize: 12,
      },
      chevron: {
        width: 12, flex: '0 0 12px', color: 'var(--dsw-alias-label-secondary)',
        fontSize: 11, lineHeight: 1,
      },
      title: { flex: '0 0 auto', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' },
      summary: {
        minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
        color: 'var(--dsw-alias-label-secondary)',
      },
      dismiss: {
        padding: '4px 6px', border: 0, background: 'transparent', color: 'var(--dsw-alias-label-tertiary)',
        cursor: 'pointer', fontSize: 18, lineHeight: 1, flex: '0 0 auto',
      },
      track: {
        height: 2, width: '100%', overflow: 'hidden', borderRadius: 999,
        background: 'var(--dsw-alias-border-l2)',
      },
      itemTrack: {
        height: 6, width: '100%', overflow: 'hidden', borderRadius: 999,
        background: 'var(--dsw-alias-border-l2)',
      },
      fill: {
        height: '100%', borderRadius: 999,
        background: 'var(--dsw-alias-button-primary-fill)',
        transition: 'width .2s ease',
      },
      indeterminate: {
        height: '100%', width: '35%',
        background: 'var(--dsw-alias-button-primary-fill)',
        animation: 'tg-archive-activity-indeterminate 1.2s ease-in-out infinite',
      },
      body: {
        maxHeight: '40vh', overflowY: 'auto', padding: '4px 0 10px',
        display: 'flex', flexDirection: 'column', gap: 8,
      },
      item: {
        display: 'flex', flexDirection: 'column', gap: 5, padding: '10px 0',
        borderTop: '.5px solid var(--dsw-alias-border-l2)',
      },
      itemHeader: {
        display: 'flex', alignItems: 'center', justifyContent: 'space-between',
        gap: 8, flexWrap: 'wrap',
      },
      itemTitle: { fontSize: 13, fontWeight: 600, color: 'var(--dsw-alias-label-primary)' },
      itemStatus: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' },
      itemMeta: { fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-label-secondary)' },
      itemError: {
        fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-state-error-primary)',
        whiteSpace: 'pre-wrap', wordBreak: 'break-word',
      },
      actions: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' },
      compactButton: { ...styles.button, height: 24, padding: '0 8px', fontSize: 12 },
    }

    function Field({ label, children, style }) {
      return h(
        'label',
        { style: { ...styles.field, ...(style ?? {}) } },
        h('span', { style: styles.label }, label),
        children,
      )
    }

    function indexText(chat, t) {
      const index = chat.index || {}
      if (index.error) return `${t('indexError')}: ${index.error}`
      if (!index.tableExists) return t('indexMissing')
      if (!index.indexExists) return t('indexExact')
      const parts = [`${t('indexIvf')} · ${index.numIndexedRows ?? 0}/${index.rows ?? 0}`]
      if ((index.numUnindexedRows ?? 0) > 0) {
        parts.push(`${t('indexUnindexed')} ${index.numUnindexedRows}`)
      }
      return parts.join(' · ')
    }

    function ActivityBar({ t }) {
      const activity = useActivityState()
      const [expanded, setExpanded] = useState(readActivityExpanded)
      const [cancellingId, setCancellingId] = useState(null)
      const [actionError, setActionError] = useState(null)

      const visibleJobs = activity.jobs.filter((job) => activity.engagedIds.includes(job.id))
      useEffect(() => {
        if (visibleJobs.length === 0) setActionError(null)
      }, [visibleJobs.length])
      if (visibleJobs.length === 0) return null

      const activeJobs = visibleJobs.filter(isActiveJob)
      const focus = activeJobs[0] ?? visibleJobs[0]
      const focusPercent = isActiveJob(focus) ? jobProgressPercent(focus) : null
      const target = jobTarget(focus)
      const summary = [
        jobTypeText(focus, t),
        target,
        jobPhaseText(focus, t),
      ].filter(Boolean).join(' · ')
      const activeSummary = activeJobs.length > 1 ? `${summary} · +${activeJobs.length - 1}` : summary
      const headerSummary = focusPercent !== null ? `${activeSummary} · ${focusPercent}%` : activeSummary

      const toggleExpanded = () => {
        setExpanded((current) => {
          const next = !current
          saveActivityExpanded(next)
          return next
        })
      }

      const dismiss = () => {
        for (const job of visibleJobs) {
          if (!isActiveJob(job)) activityStore.dismiss(job.id)
        }
      }

      const cancel = async (jobId) => {
        setActionError(null)
        setCancellingId(jobId)
        try {
          await api('/api/tg-archive/job/cancel', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ id: jobId }),
          })
          await activityStore.refresh()
        } catch (caught) {
          setActionError(caught.message)
        } finally {
          setCancellingId(null)
        }
      }

      return h(
        'div',
        { style: activityStyles.root, role: 'region', 'aria-label': t('activityTitle') },
        h(
          'style',
          null,
          '@keyframes tg-archive-activity-indeterminate {' +
            '0%{transform:translateX(-100%)}100%{transform:translateX(300%)}}' +
            '@media (prefers-reduced-motion: reduce){' +
            '[data-tg-activity-indeterminate]{animation:none!important;width:100%!important;opacity:.35}}',
        ),
        h(
          'div',
          { style: activityStyles.inner },
          h(
            'div',
            { style: activityStyles.header },
            h(
              'button',
              {
                type: 'button',
                style: activityStyles.toggle,
                onClick: toggleExpanded,
                'aria-expanded': expanded,
                'aria-controls': 'tg-archive-activity-body',
                title: expanded ? t('activityCollapse') : t('activityExpand'),
              },
              h('span', { style: activityStyles.chevron, 'aria-hidden': 'true' }, expanded ? '▾' : '▸'),
              h('span', { style: activityStyles.title }, t('activityTitle')),
              h('span', { style: activityStyles.summary, title: headerSummary }, headerSummary),
              activity.error !== null
                ? h(
                  'span',
                  {
                    style: { color: 'var(--dsw-alias-state-error-primary)', flex: '0 0 auto' },
                    title: activity.error,
                  },
                  '⚠',
                )
                : null,
            ),
            activeJobs.length === 0
              ? h(
                'button',
                {
                  type: 'button',
                  style: activityStyles.dismiss,
                  'aria-label': t('activityDismiss'),
                  title: t('activityDismiss'),
                  onClick: dismiss,
                },
                '×',
              )
              : null,
          ),
          activeJobs.length > 0
            ? h(
              'div',
              {
                style: activityStyles.track,
                role: 'progressbar',
                'aria-valuemin': 0,
                'aria-valuemax': 100,
                ...(focusPercent !== null ? { 'aria-valuenow': focusPercent } : {}),
                'aria-label': `${jobTypeText(focus, t)}: ${jobPhaseText(focus, t)}`,
              },
              focusPercent !== null
                ? h('div', { style: { ...activityStyles.fill, width: `${focusPercent}%` } })
                : h('div', {
                  style: activityStyles.indeterminate,
                  'data-tg-activity-indeterminate': '',
                }),
            )
            : null,
          expanded
            ? h(
              'div',
              { id: 'tg-archive-activity-body', style: activityStyles.body },
              activity.error !== null
                ? h(
                  'div',
                  { style: activityStyles.itemError, role: 'alert' },
                  `${t('activityLoadError')}: ${activity.error} `,
                  h(
                    'button',
                    {
                      type: 'button',
                      style: activityStyles.compactButton,
                      onClick: () => void activityStore.refresh(),
                    },
                    t('retry'),
                  ),
                )
                : null,
              actionError !== null
                ? h(
                  'div',
                  { style: activityStyles.itemError, role: 'alert' },
                  `${t('activityCancelError')}: ${actionError}`,
                )
                : null,
              visibleJobs.map((job) => {
                const active = isActiveJob(job)
                const percent = jobProgressPercent(job)
                const phase = jobPhaseText(job, t)
                const typeLabel = jobTypeText(job, t)
                const jobName = jobTarget(job)
                const index = job?.result?.index
                const metrics = jobMetricParts(job, t)
                const elapsed = jobElapsed(job)
                if (elapsed !== '') metrics.push(`${t('activityElapsed')}: ${elapsed}`)
                const status = `${phase}${percent !== null ? ` · ${percent}%` : ''}`
                return h(
                  'div',
                  { key: job.id, style: activityStyles.item },
                  h(
                    'div',
                    { style: activityStyles.itemHeader },
                    h(
                      'span',
                      { style: activityStyles.itemTitle },
                      `${typeLabel}${jobName ? ` · ${jobName}` : ''}`,
                    ),
                    h('span', { style: activityStyles.itemStatus }, status),
                  ),
                  active
                    ? h(
                      'div',
                      {
                        style: activityStyles.itemTrack,
                        role: 'progressbar',
                        'aria-valuemin': 0,
                        'aria-valuemax': 100,
                        ...(percent !== null ? { 'aria-valuenow': percent } : {}),
                        'aria-label': `${typeLabel}: ${phase}`,
                      },
                      percent !== null
                        ? h('div', { style: { ...activityStyles.fill, width: `${percent}%` } })
                        : h('div', {
                          style: activityStyles.indeterminate,
                          'data-tg-activity-indeterminate': '',
                        }),
                    )
                    : null,
                  metrics.length > 0
                    ? h('div', { style: activityStyles.itemMeta }, metrics.join(' · '))
                    : null,
                  index !== undefined && index !== null
                    ? h(
                      'div',
                      { style: activityStyles.itemMeta },
                      `${t('activityIndex')}: ${indexText({ index }, t)}`,
                    )
                    : null,
                  job.error
                    ? h('div', { style: activityStyles.itemError }, job.error)
                    : null,
                  active
                    ? h(
                      'div',
                      { style: activityStyles.actions },
                      h(
                        'button',
                        {
                          type: 'button',
                          style: activityStyles.compactButton,
                          disabled: cancellingId === job.id,
                          onClick: () => void cancel(job.id),
                        },
                        cancellingId === job.id ? t('phase_cancelling') : t('cancelJob'),
                      ),
                    )
                    : null,
                )
              }),
            )
            : null,
        ),
      )
    }

    function Section(props) {
      const t = props.t
      const [chats, setChats] = useState([])
      const [lance, setLance] = useState({ state: 'uninitialized', error: null })
      const [loadingChats, setLoadingChats] = useState(false)
      const [error, setError] = useState(null)
      const [notice, setNotice] = useState(null)
      const [selectedJobId, setSelectedJobId] = useState(null)
      const [uploading, setUploading] = useState(false)
      const [sources, setSources] = useState([])
      const [selectedSourceKey, setSelectedSourceKey] = useState('')
      const [mnemonic, setMnemonic] = useState('')
      const [mnemonicLocked, setMnemonicLocked] = useState(false)
      const [importFile, setImportFile] = useState(null)
      const [settings, setSettings] = useState(null)
      const [settingsForm, setSettingsForm] = useState(null)
      const [apiKeyInfo, setApiKeyInfo] = useState({ configured: false, writable: true })
      const [apiKeyInput, setApiKeyInput] = useState('')
      const [settingsSaving, setSettingsSaving] = useState(false)
      const [checking, setChecking] = useState(false)
      const [checkResult, setCheckResult] = useState(null)
      const fileInputRef = useRef(null)
      const uploadAbortRef = useRef(null)
      const flowRef = useRef({ mode: 'import', chat: null })
      const mountedRef = useRef(true)
      const handledTerminalRef = useRef(new Set())
      const activity = useActivityState()
      const job = selectedJobId === null
        ? null
        : (activity.jobs.find((candidate) => candidate.id === selectedJobId) ?? null)

      const jobActive = isActiveJob(job)
      const busy = uploading || settingsSaving || checking || jobActive

      const loadChats = useCallback(async () => {
        setLoadingChats(true)
        try {
          const result = await api('/api/tg-archive/chats')
          if (!mountedRef.current) return
          setChats(result.chats ?? [])
          setLance(result.lance ?? { state: 'uninitialized', error: null })
        } catch (caught) {
          if (mountedRef.current) setError(caught.message)
        } finally {
          if (mountedRef.current) setLoadingChats(false)
        }
      }, [])

      const loadSettings = useCallback(async () => {
        try {
          const result = await api('/api/tg-archive/settings')
          if (!mountedRef.current) return
          setSettings(result.settings ?? null)
          setSettingsForm(result.settings ? {
            baseUrl: result.settings.baseUrl,
            model: result.settings.model,
            dimensions: String(result.settings.dimensions),
            queryInstruction: result.settings.queryInstruction ?? '',
            batchSize: String(result.settings.batchSize),
            concurrency: String(result.settings.concurrency ?? 4),
          } : null)
          setApiKeyInfo(result.apiKey ?? { configured: false, writable: true })
        } catch (caught) {
          if (mountedRef.current) setError(caught.message)
        }
      }, [])

      useEffect(() => {
        mountedRef.current = true
        void loadChats()
        void loadSettings()
        return () => {
          mountedRef.current = false
          uploadAbortRef.current?.abort()
        }
      }, [loadChats, loadSettings])

      useEffect(() => {
        if (selectedJobId === null && activity.focusedId !== null) {
          setSelectedJobId(activity.focusedId)
        }
      }, [activity.focusedId, selectedJobId])

      useEffect(() => {
        if (!isTerminalJob(job)) return
        if (handledTerminalRef.current.has(job.id)) return
        handledTerminalRef.current.add(job.id)
        if (job.status === 'done') {
          setError(null)
          setNotice(t('jobDone'))
        } else if (job.status === 'failed') {
          setError(job.error || t('genericError'))
        }
        void loadChats()
      }, [job, loadChats, t])

      const startJob = (result) => {
        setError(null)
        setNotice(null)
        setSelectedJobId(result.jobId)
        activityStore.track(result.jobId, result.job ?? null)
      }

      const runPeek = async (file, flow) => {
        setError(null)
        setNotice(null)
        setUploading(true)
        setSources([])
        setSelectedSourceKey('')
        setMnemonic('')
        setMnemonicLocked(false)
        uploadAbortRef.current?.abort()
        const controller = new AbortController()
        uploadAbortRef.current = controller
        try {
          const result = await api('/api/tg-archive/peek', {
            method: 'POST',
            headers: { 'content-type': 'application/octet-stream' },
            body: file,
            signal: controller.signal,
          })
          if (!mountedRef.current) return
          const nextSources = result.sources ?? []
          setSources(nextSources)
          if (flow.mode === 'update' && flow.chat) {
            const match = nextSources.find((source) =>
              source.tgId === flow.chat.tgId && (source.topicId ?? null) === (flow.chat.topicId ?? null))
            if (match === undefined) {
              setError(t('sourceMismatch'))
              setImportFile(null)
            } else {
              setSelectedSourceKey(match.key)
              setMnemonic(flow.chat.mnemonic)
              setMnemonicLocked(true)
              setImportFile(file)
            }
          } else if (nextSources.length === 1) {
            const source = nextSources[0]
            setSelectedSourceKey(source.key)
            setMnemonic(source.existingMnemonic || source.suggestedMnemonic || '')
            setImportFile(file)
          } else {
            setImportFile(file)
          }
        } catch (caught) {
          if (caught?.name !== 'AbortError') setError(caught.message)
          setImportFile(null)
        } finally {
          if (mountedRef.current) setUploading(false)
        }
      }

      const onFileChange = (event) => {
        const file = event.target.files?.[0] ?? null
        event.target.value = ''
        if (file === null) return
        const flow = flowRef.current ?? { mode: 'import', chat: null }
        flowRef.current = { mode: 'import', chat: null }
        void runPeek(file, flow)
      }

      const startImportFlow = () => {
        flowRef.current = { mode: 'import', chat: null }
        fileInputRef.current?.click()
      }

      const startUpdateFlow = (chat) => {
        flowRef.current = { mode: 'update', chat }
        fileInputRef.current?.click()
      }

      const onSourceChange = (event) => {
        const key = event.target.value
        setSelectedSourceKey(key)
        if (!mnemonicLocked) {
          const source = sources.find((candidate) => candidate.key === key)
          if (source) setMnemonic(source.existingMnemonic || source.suggestedMnemonic || '')
        }
      }

      const startImport = async () => {
        if (importFile === null || selectedSourceKey === '') return
        setError(null)
        setNotice(null)
        setUploading(true)
        uploadAbortRef.current?.abort()
        const controller = new AbortController()
        uploadAbortRef.current = controller
        try {
          const params = new URLSearchParams()
          params.set('chat', selectedSourceKey)
          if (mnemonic.trim() !== '') params.set('mnemonic', mnemonic.trim())
          const result = await api(`/api/tg-archive/import?${params.toString()}`, {
            method: 'POST',
            headers: { 'content-type': 'application/octet-stream' },
            body: importFile,
            signal: controller.signal,
          })
          if (!mountedRef.current) return
          startJob(result)
        } catch (caught) {
          if (caught?.name !== 'AbortError') setError(caught.message)
        } finally {
          if (mountedRef.current) setUploading(false)
        }
      }

      const cancelJob = async () => {
        if (job === null || !jobActive) return
        try {
          const result = await api('/api/tg-archive/job/cancel', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ id: job.id }),
          })
          activityStore.track(job.id, result.job)
        } catch (caught) {
          setError(caught.message)
        }
      }

      const runChatAction = async (route, chat) => {
        try {
          const result = await api(`/api/tg-archive/${route}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ mnemonic: chat.mnemonic }),
          })
          startJob(result)
        } catch (caught) {
          setError(caught.message)
        }
      }

      const removeChat = (chat) => {
        if (!window.confirm(t('confirmDelete'))) return
        void runChatAction('chats/delete', chat)
      }

      const updateSettingField = (field) => (event) => {
        const value = event.target.value
        setSettingsForm((current) => ({ ...(current ?? {}), [field]: value }))
      }

      const saveSettings = async () => {
        if (settingsForm === null) return
        setError(null)
        setNotice(null)
        setSettingsSaving(true)
        try {
          const payload = {
            baseUrl: settingsForm.baseUrl.trim(),
            model: settingsForm.model.trim(),
            dimensions: Number(settingsForm.dimensions),
            queryInstruction: settingsForm.queryInstruction,
            batchSize: Number(settingsForm.batchSize),
            concurrency: Number(settingsForm.concurrency),
          }
          if (apiKeyInput.trim() !== '') payload.apiKey = apiKeyInput.trim()
          const result = await api('/api/tg-archive/settings', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
          })
          setSettings(result.settings ?? null)
          setSettingsForm(result.settings ? {
            baseUrl: result.settings.baseUrl,
            model: result.settings.model,
            dimensions: String(result.settings.dimensions),
            queryInstruction: result.settings.queryInstruction ?? '',
            batchSize: String(result.settings.batchSize),
            concurrency: String(result.settings.concurrency ?? 4),
          } : null)
          setApiKeyInfo(result.apiKey ?? apiKeyInfo)
          setApiKeyInput('')
          setNotice(t('settingsSaved'))
        } catch (caught) {
          setError(caught.message)
        } finally {
          setSettingsSaving(false)
        }
      }

      const clearApiKey = async () => {
        setError(null)
        setNotice(null)
        setSettingsSaving(true)
        try {
          const result = await api('/api/tg-archive/settings', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ apiKey: null }),
          })
          setApiKeyInfo(result.apiKey ?? { configured: false, writable: true })
          setApiKeyInput('')
          setNotice(t('settingsSaved'))
        } catch (caught) {
          setError(caught.message)
        } finally {
          setSettingsSaving(false)
        }
      }

      const checkEmbedding = async () => {
        setError(null)
        setNotice(null)
        setChecking(true)
        setCheckResult(null)
        try {
          const result = await api('/api/tg-archive/settings/check', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: '{}',
          })
          setCheckResult(result.check)
        } catch (caught) {
          setError(caught.message)
        } finally {
          setChecking(false)
        }
      }

      const phaseLabel = job ? jobPhaseText(job, t) : ''
      const progress = job
        ? (jobProgressPercent(job) ?? (job.status === 'done' ? 100 : null))
        : null
      const jobMetrics = job === null
        ? []
        : jobMetricParts(job, t).concat(
          jobElapsed(job) === '' ? [] : [`${t('activityElapsed')}: ${jobElapsed(job)}`],
        )

      return h(
        'section',
        { style: styles.section },
        h('h2', { style: styles.heading }, t('heading')),
        error !== null ? h('div', { style: styles.error, role: 'alert' }, `${t('errorTitle')}: ${error}`) : null,
        notice !== null ? h('div', { style: styles.notice, role: 'status' }, notice) : null,
        lance.state === 'error'
          ? h(
            'div',
            { style: styles.error, role: 'alert' },
            h('div', { style: { fontWeight: 600 } }, t('lanceWarning')),
            h('div', null, lance.error || ''),
            h(
              'button',
              { type: 'button', style: { ...styles.button, marginTop: 8 }, onClick: () => void loadChats() },
              t('retry'),
            ),
          )
          : null,
        h(
          'div',
          { style: styles.card },
          h(
            'div',
            { style: styles.between },
            h('h3', { style: styles.cardTitle }, t('chatsTitle')),
            h(
              'button',
              { type: 'button', style: styles.button, disabled: busy, onClick: () => void loadChats() },
              loadingChats ? t('saving') : t('refresh'),
            ),
          ),
          chats.length === 0
            ? h('p', { style: styles.muted }, t('noChats'))
            : h(
              'div',
              null,
              chats.map((chat) => h(
                'div',
                { key: chat.id, style: styles.chatRow },
                h(
                  'div',
                  { style: { minWidth: 0, flex: '1 1 auto' } },
                  h('div', { style: { fontSize: 14, fontWeight: 600, color: 'var(--dsw-alias-label-primary)' } }, chat.title),
                  h(
                    'div',
                    { style: styles.muted },
                    `${chat.mnemonic} · ${chat.messageCount} ${t('colMessages')} · ${t('colLast')}: ${formatDate(chat.lastDate)}`,
                  ),
                  h(
                    'div',
                    { style: styles.subtle },
                    `${chat.embeddingModel || t('apiKeyNotConfigured')} · ${chat.dim || 0} dim · ${indexText(chat, t)}`,
                  ),
                ),
                h(
                  'div',
                  { style: styles.row },
                  h(
                    'button',
                    { type: 'button', style: styles.button, disabled: busy, onClick: () => startUpdateFlow(chat) },
                    t('update'),
                  ),
                  h(
                    'button',
                    { type: 'button', style: styles.button, disabled: busy, onClick: () => void runChatAction('chats/reembed', chat) },
                    t('reembed'),
                  ),
                  h(
                    'button',
                    { type: 'button', style: styles.button, disabled: busy, onClick: () => void runChatAction('chats/rebuild-index', chat) },
                    t('rebuild'),
                  ),
                  h(
                    'button',
                    { type: 'button', style: styles.button, disabled: busy, onClick: () => removeChat(chat) },
                    t('remove'),
                  ),
                ),
              )),
            ),
        ),
        h(
          'div',
          { style: styles.card },
          h('h3', { style: styles.cardTitle }, t('importTitle')),
          h(
            'div',
            { style: styles.row },
            h(
              'button',
              {
                type: 'button',
                style: styles.button,
                disabled: busy,
                onClick: startImportFlow,
              },
              t('fileChoose'),
            ),
            importFile !== null
              ? h('span', { style: styles.muted }, `${importFile.name} ${formatBytes(importFile.size)}`)
              : null,
          ),
          h('input', {
            ref: fileInputRef,
            type: 'file',
            accept: '.json,application/json',
            style: { display: 'none' },
            onChange: onFileChange,
          }),
          sources.length > 0
            ? h(
              Field,
              { label: t('sourceLabel') },
              h(
                'select',
                { style: styles.select, value: selectedSourceKey, onChange: onSourceChange },
                h('option', { value: '' }, t('sourcePlaceholder')),
                sources.map((source) => h(
                  'option',
                  { key: source.key, value: source.key },
                  `${source.name || source.key} · ${source.msgCount}`,
                )),
              ),
            )
            : null,
          sources.length > 0
            ? h(
              Field,
              { label: t('mnemonicLabel') },
              h('input', {
                style: styles.input,
                value: mnemonic,
                placeholder: t('mnemonicPlaceholder'),
                readOnly: mnemonicLocked,
                onChange: (event) => setMnemonic(event.target.value),
              }),
            )
            : null,
          h(
            'div',
            { style: styles.row },
            h(
              'button',
              {
                type: 'button',
                style: styles.primary,
                disabled: busy || importFile === null || selectedSourceKey === '',
                onClick: () => void startImport(),
              },
              uploading ? t('saving') : t('importStart'),
            ),
          ),
          job !== null
            ? h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: 6, marginTop: 4 } },
              h(
                'div',
                { style: styles.between },
                h('span', { style: styles.label }, t('jobTitle')),
                h(
                  'span',
                  { style: styles.muted },
                  `${jobTypeText(job, t)} · ${job.status}${phaseLabel ? ` · ${phaseLabel}` : ''}`,
                ),
              ),
              progress !== null
                ? h(
                  'div',
                  {
                    style: styles.progressOuter,
                    role: 'progressbar',
                    'aria-valuemin': 0,
                    'aria-valuemax': 100,
                    'aria-valuenow': progress,
                  },
                  h('div', { style: { ...styles.progressInner, width: `${progress}%` } }),
                )
                : null,
              jobMetrics.length > 0
                ? h('div', { style: styles.muted }, jobMetrics.join(' · '))
                : null,
              job.result?.index
                ? h(
                  'div',
                  { style: styles.muted },
                  `${t('activityIndex')}: ${indexText({ index: job.result.index }, t)}`,
                )
                : null,
              job.error ? h('div', { style: styles.error }, job.error) : null,
              jobActive
                ? h(
                  'div',
                  { style: styles.row },
                  h(
                    'button',
                    { type: 'button', style: styles.button, disabled: uploading, onClick: () => void cancelJob() },
                    t('cancelJob'),
                  ),
                )
                : null,
            )
            : null,
        ),
        h(
          'div',
          { style: styles.card },
          h('h3', { style: styles.cardTitle }, t('settingsTitle')),
          settingsForm !== null
            ? h(
              'div',
              { style: { display: 'flex', flexWrap: 'wrap', gap: 12 } },
              h(
                Field,
                { label: t('baseUrl'), style: styles.settingsField },
                h('input', { style: styles.input, value: settingsForm.baseUrl, onChange: updateSettingField('baseUrl') }),
              ),
              h(
                Field,
                { label: t('model'), style: styles.settingsField },
                h('input', { style: styles.input, value: settingsForm.model, onChange: updateSettingField('model') }),
              ),
              h(
                Field,
                { label: t('dimensions'), style: styles.settingsField },
                h('input', {
                  style: styles.input,
                  type: 'number',
                  min: 1,
                  value: settingsForm.dimensions,
                  onChange: updateSettingField('dimensions'),
                }),
              ),
              h(
                Field,
                { label: t('batchSize'), style: styles.settingsField },
                h('input', {
                  style: styles.input,
                  type: 'number',
                  min: 1,
                  value: settingsForm.batchSize,
                  onChange: updateSettingField('batchSize'),
                }),
              ),
              h(
                Field,
                { label: t('concurrency'), style: styles.settingsField },
                h('input', {
                  style: styles.input,
                  type: 'number',
                  min: 1,
                  max: 32,
                  value: settingsForm.concurrency,
                  onChange: updateSettingField('concurrency'),
                }),
              ),
              h(
                Field,
                { label: t('apiKey'), style: styles.settingsField },
                h('input', {
                  style: styles.input,
                  type: 'password',
                  autoComplete: 'off',
                  value: apiKeyInput,
                  placeholder: apiKeyInfo.configured ? t('apiKeyConfigured') : t('apiKeyNotConfigured'),
                  onChange: (event) => setApiKeyInput(event.target.value),
                }),
              ),
            )
            : h('p', { style: styles.muted }, t('saving')),
          settingsForm !== null
            ? h(
              Field,
              { label: t('queryInstruction') },
              h('textarea', {
                style: styles.textarea,
                value: settingsForm.queryInstruction,
                onChange: updateSettingField('queryInstruction'),
              }),
            )
            : null,
          h(
            'div',
            { style: styles.row },
            h(
              'button',
              { type: 'button', style: styles.primary, disabled: busy || settingsForm === null, onClick: () => void saveSettings() },
              settingsSaving ? t('saving') : t('save'),
            ),
            h(
              'button',
              { type: 'button', style: styles.button, disabled: busy, onClick: () => void checkEmbedding() },
              checking ? t('checking') : t('check'),
            ),
            apiKeyInfo.configured
              ? h(
                'button',
                { type: 'button', style: styles.button, disabled: busy, onClick: () => void clearApiKey() },
                t('clearKey'),
              )
              : null,
          ),
          h(
            'p',
            { style: styles.muted },
            `${t('apiKey')}: ${apiKeyInfo.configured ? t('apiKeyConfigured') : t('apiKeyNotConfigured')}`,
          ),
          checkResult !== null
            ? h(
              'div',
              { style: styles.notice, role: 'status' },
              `${t('checkResult')}: ${checkResult.model} · ${checkResult.dimensions} dim · ${checkResult.latencyMs} ms`,
            )
            : null,
        ),
      )
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        const t = ctx.locale.bind(NS)
        ctx.effect(
          () => ctx.locale.register(NS, { en, zh, ru }),
          'telegram-chat-archive: dictionaries',
        )
        ctx.slots.inject('settings.section', () =>
          ctx.slots.register(
            {
              name: 'settings.section',
              id: 'telegram-archive',
              order: 30,
              label: () => t('nav'),
              inject: () => ({ t }),
            },
            Section,
          ),
        )
        ctx.slots.inject('shell.bottom', () =>
          ctx.slots.register(
            {
              name: 'shell.bottom',
              inject: () => ({ t }),
            },
            ActivityBar,
          ),
        )
      },
    }
  },
})
