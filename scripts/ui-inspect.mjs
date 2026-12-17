// Разведка GUI: токен из лога → логин → дамп текста и структуры композера.
import fs from 'node:fs'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const { chromium } = require('/usr/local/lib/node_modules/playwright')

const log = fs.readFileSync('/tmp/dsh.log', 'utf8')
const m = log.match(/token=([A-Za-z0-9_\-]+)/g)
if (!m) { console.error('token not found'); process.exit(1) }
const token = m[m.length - 1].split('=')[1]

const browser = await chromium.launch({ args: ['--no-sandbox'] })
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } })
await page.goto(`http://127.0.0.1:3079/?token=${token}`, { waitUntil: 'networkidle', timeout: 60000 })
await page.waitForTimeout(5000)
console.log('TITLE:', await page.title())
const text = await page.evaluate(() => document.body.innerText.slice(0, 4000))
console.log('=== BODY TEXT ===')
console.log(text)
console.log('=== COMPOSER CANDIDATES ===')
const info = await page.evaluate(() => {
  const out = []
  for (const el of document.querySelectorAll('textarea, [contenteditable="true"], [role="textbox"]')) {
    out.push({
      tag: el.tagName, cls: (el.className || '').toString().slice(0, 80),
      ph: el.getAttribute('placeholder'), aria: el.getAttribute('aria-label'),
      role: el.getAttribute('role'), ce: el.getAttribute('contenteditable'),
      html: el.innerHTML.slice(0, 120),
    })
  }
  return out
})
console.log(JSON.stringify(info, null, 1))
await browser.close()
