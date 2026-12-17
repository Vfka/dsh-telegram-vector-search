/**
 * Browser half of the Telegram Chat Archive bundle.
 *
 * Stage 1 (skeleton): registers one settings section with a short placeholder.
 * The locale namespaces follow the client locale contract, so English and
 * Chinese are the required baseline dictionaries and Russian is included.
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-telegram-archive',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const NS = 'telegramArchive'

    const en = {
      nav: 'Telegram archive',
      heading: 'Telegram chat archive',
      body: 'This section will hold the import of Telegram chat exports and the list of imported chats.',
      stage: 'Stage 1: plugin skeleton. Import and search arrive in later versions.',
    }
    const zh = {
      nav: 'Telegram 存档',
      heading: 'Telegram 聊天存档',
      body: '此部分将用于导入 Telegram 聊天导出文件并列出已导入的聊天。',
      stage: '阶段 1：插件骨架。导入和搜索将在后续版本中加入。',
    }
    const ru = {
      nav: 'Telegram-архив',
      heading: 'Архив чатов Telegram',
      body: 'В этом разделе появятся импорт выгрузок Telegram-чатов и список загруженных чатов.',
      stage: 'Этап 1: каркас плагина. Импорт и поиск появятся в следующих версиях.',
    }

    function Section(props) {
      const t = props.t
      return h(
        'section',
        { style: { display: 'flex', flexDirection: 'column', gap: 12, padding: '4px 0', maxWidth: 720 } },
        h(
          'h2',
          { style: { margin: 0, fontSize: 18, fontWeight: 600, lineHeight: '24px', color: 'var(--dsw-alias-label-primary)' } },
          t('heading'),
        ),
        h(
          'p',
          { style: { margin: 0, fontSize: 13, lineHeight: '20px', color: 'var(--dsw-alias-label-secondary)' } },
          t('body'),
        ),
        h(
          'p',
          {
            style: {
              margin: 0,
              alignSelf: 'flex-start',
              padding: '2px 8px',
              border: '.5px solid var(--dsw-alias-border-l2)',
              borderRadius: 'var(--dsw-radius-md)',
              background: 'var(--dsw-alias-bg-module-platform)',
              fontSize: 12,
              lineHeight: '18px',
              color: 'var(--dsw-alias-label-secondary)',
            },
          },
          t('stage'),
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
      },
    }
  },
})
