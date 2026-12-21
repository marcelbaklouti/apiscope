import { expect, test } from '@playwright/test'

test('now is the landing view and shows the health verdict', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('health-verdict')).toBeVisible()
  await expect(page.getByTestId('insights-list')).toBeVisible()
})

test('a finding expands to reveal a paste-ready fix and evidence deep-link', async ({ page }) => {
  await page.goto('/#/now')
  const firstToggle = page.getByTestId('finding-toggle').first()
  await firstToggle.click()
  await expect(page.getByTestId('finding-snippet').first()).toBeVisible()
  const evidence = page.getByTestId('finding-evidence').first()
  await expect(evidence).toHaveAttribute('href', /#\//)
})

test('copy-fix writes the snippet and confirms', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  await page.goto('/#/now')
  await page.getByTestId('finding-toggle').first().click()
  await page.getByTestId('finding-copy').first().click()
  await expect(page.getByTestId('finding-copied').first()).toBeVisible()
})

test('the evidence deep-link navigates into the pre-filtered expert view', async ({ page }) => {
  await page.goto('/#/now')
  await page.getByTestId('finding-toggle').first().click()
  await page.getByTestId('finding-evidence').first().click()
  await expect(page).toHaveURL(/#\/(routes|requests)/)
})

test('dismissing a finding removes its card and offers restore', async ({ page }) => {
  await page.goto('/#/now')
  await expect(page.getByTestId('insights-list')).toBeVisible()
  const before = await page.getByTestId('finding-title').count()
  await page.getByTestId('finding-dismiss').first().click()
  await expect(page.getByTestId('finding-title')).toHaveCount(before - 1)
  await expect(page.getByTestId('insights-restore')).toBeVisible()
})

test('insufficient-data state before enough traffic', async ({ page }) => {
  await page.goto('http://127.0.0.1:4656/#/now')
  await expect(page.getByTestId('insights-insufficient')).toBeVisible()
})

test('all-clear empty state lists what was checked', async ({ page }) => {
  await page.goto('http://127.0.0.1:4657/#/now')
  await expect(page.getByTestId('insights-empty')).toBeVisible()
  await expect(page.getByTestId('insights-checked')).toBeVisible()
})

test('mobile layout collapses nav and avoids horizontal overflow', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 })
  await page.goto('/#/now')
  await expect(page.getByTestId('mobile-nav')).toBeVisible()
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)
  expect(overflow).toBe(true)
})

test('routes table does not break the page layout on mobile', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 })
  await page.goto('/#/routes')
  const bodyOverflow = await page.evaluate(() => document.body.scrollWidth <= window.innerWidth + 1)
  expect(bodyOverflow).toBe(true)
})

test('reduced motion renders the verdict value immediately and is stable', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.goto('/#/now')
  await expect(page.getByTestId('health-verdict')).toBeVisible()
})

test('routes view annotates p95 with a plain-language explainer', async ({ page }) => {
  await page.goto('/#/routes')
  await expect(page.getByTestId('metric-explainer').first()).toBeAttached()
})

test('now renders seeded traffic', async ({ page }) => {
  await page.goto('/#/now')
  await expect(page.getByTestId('span-count')).toContainText('65 requests')
  await expect(page.getByTestId('latency-strip')).toBeVisible()
})

test('requests visual snapshot dark and light', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.goto('/#/requests/seed-4')
  await expect(page.getByTestId('span-detail-title')).toBeVisible()
  await expect(page).toHaveScreenshot('requests-dark.png', { mask: [page.getByTestId('latency-strip')] })
  await page.getByTestId('open-settings').click()
  await page.getByRole('group', { name: 'theme' }).getByRole('button', { name: 'Paper' }).click()
  await page.keyboard.press('Escape')
  await expect(page).toHaveScreenshot('requests-light.png', { mask: [page.getByTestId('latency-strip')] })
})

test('now visual snapshot dark and light (desktop)', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.goto('/#/now')
  await expect(page.getByTestId('health-verdict')).toBeVisible()
  await expect(page).toHaveScreenshot('now-desktop-dark.png', { mask: [page.getByTestId('latency-strip')] })
  await page.getByTestId('open-settings').click()
  await page.getByRole('group', { name: 'theme' }).getByRole('button', { name: 'Paper' }).click()
  await page.keyboard.press('Escape')
  await expect(page).toHaveScreenshot('now-desktop-light.png', { mask: [page.getByTestId('latency-strip')] })
})

test('now visual snapshot mobile', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.setViewportSize({ width: 375, height: 812 })
  await page.goto('/#/now')
  await expect(page.getByTestId('health-verdict')).toBeVisible()
  await expect(page).toHaveScreenshot('now-mobile-dark.png', { mask: [page.getByTestId('latency-strip')] })
})

test('inspector deep link shows waterfall, payload and redaction badge', async ({ page }) => {
  await page.goto('/#/requests/seed-0')
  await expect(page.getByTestId('span-detail-title')).toContainText('GET /api/users/0')
  await expect(page.getByText('downstream')).toBeVisible()
  await expect(page.getByText('1 redacted')).toBeVisible()
})

test('keyboard j and k move the request selection through the newest-first list', async ({ page }) => {
  await page.goto('/#/requests/seed-1')
  await expect(page.getByTestId('span-detail-title')).toContainText('GET /api/users/1')
  await expect(page.getByTestId('span-list').locator('tr[data-selected="true"]')).toContainText('/api/users/1')
  await page.keyboard.press('j')
  await expect(page).toHaveURL(/seed-report-2$/)
  await page.keyboard.press('k')
  await expect(page).toHaveURL(/seed-1$/)
})

test('status filter queries storage and narrows the list', async ({ page }) => {
  await page.goto('/#/requests')
  await page.getByLabel('status filter').fill('5')
  const rows = page.getByTestId('span-list').locator('tbody tr')
  await expect(rows).toHaveCount(1)
  await expect(rows.first()).toContainText('/api/users/5')
  await expect(page.getByTestId('reset-filters')).toBeVisible()
  await page.getByTestId('reset-filters').click()
  await expect(rows).not.toHaveCount(1)
})

test('an invalid filter shows the collector error instead of an empty list', async ({ page }) => {
  await page.goto('/#/requests')
  await page.getByLabel('status filter').fill('abc')
  await expect(page.getByRole('alert')).toContainText('status must be')
})

test('error details show the error name and stack frames as editor links', async ({ page }) => {
  await page.goto('/#/requests/seed-5')
  await expect(page.getByTestId('span-error')).toContainText('TypeError: seeded failure')
  const appFrame = page.getByTestId('stack-trace').getByRole('link', { name: /users\.ts:42:11/ })
  await expect(appFrame).toHaveAttribute('href', 'vscode://file/srv/app/routes/users.ts:42:11')
  await page.getByLabel('editor for stack links').selectOption('cursor')
  await expect(appFrame).toHaveAttribute('href', 'cursor://file/srv/app/routes/users.ts:42:11')
})

test('copy as cURL leaves out redacted headers', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  await page.goto('/#/requests/seed-0')
  await expect(page.getByTestId('replay-panel')).toContainText('left out redacted headers: authorization')
  await page.getByTestId('copy-curl').click()
  await expect(page.getByTestId('replay-panel')).toContainText('cURL for bash or zsh copied')
  const copied = await page.evaluate(() => navigator.clipboard.readText())
  expect(copied).toContain("curl --globoff -X 'GET' 'http://localhost:3000/api/users/0'")
  expect(copied).toContain("-H 'accept: application/json'")
  expect(copied).not.toContain('authorization')
  await page.getByTestId('copy-curl-powershell').click()
  await expect(page.getByTestId('replay-panel')).toContainText('cURL for PowerShell copied')
  const copiedForPowerShell = await page.evaluate(() => navigator.clipboard.readText())
  expect(copiedForPowerShell).toContain(`'url = "http://localhost:3000/api/users/0"'`)
  expect(copiedForPowerShell).toContain('| curl.exe --globoff --config -')
  expect(copiedForPowerShell).not.toContain('authorization')
})

test('a captured path that points to another host cannot be copied', async ({ page }) => {
  await page.route('**/api/spans/seed-0', async (route) => {
    const response = await route.fetch()
    const detail = await response.json()
    await route.fulfill({ response, json: { ...detail, span: { ...detail.span, actualPath: '//127.0.0.1:2375/containers/create' } } })
  })
  await page.goto('/#/requests/seed-0')
  await expect(page.getByTestId('copy-refusal')).toContainText('points to a different host')
  await expect(page.getByTestId('copy-curl')).toBeDisabled()
  await expect(page.getByTestId('copy-curl-powershell')).toBeDisabled()
  await expect(page.getByTestId('copy-fetch')).toBeDisabled()
})

test('a body PowerShell cannot pass on unchanged is refused for PowerShell only', async ({ page }) => {
  await page.route('**/api/spans/seed-3', async (route) => {
    const response = await route.fetch()
    const detail = await response.json()
    await route.fulfill({ response, json: { ...detail, span: { ...detail.span, request: { ...detail.span.request, body: '{"city":"Köln"}' } } } })
  })
  await page.goto('/#/requests/seed-3')
  await expect(page.getByTestId('copy-refusal')).toContainText('Can’t copy as cURL for PowerShell')
  await expect(page.getByTestId('copy-curl-powershell')).toBeDisabled()
  await expect(page.getByTestId('copy-curl')).toBeEnabled()
})

test('export HAR link carries the active filters', async ({ page }) => {
  await page.goto('/#/requests')
  await page.getByLabel('path search').fill('orders')
  await expect(page.getByTestId('export-har')).toHaveAttribute('href', /\/api\/spans\.har\?q=orders&baseUrl=/)
})

test('pause holds back live updates', async ({ page }) => {
  await page.goto('/#/requests')
  await page.getByTestId('pause-toggle').click()
  await expect(page.getByTestId('pause-toggle')).toHaveText('Resume')
  await page.getByTestId('pause-toggle').click()
  await expect(page.getByTestId('pause-toggle')).toHaveText('Pause')
})

test('routes view lists registry with stats', async ({ page }) => {
  await page.goto('/#/routes')
  await expect(page.getByText('/api/users/:id')).toBeVisible()
  await expect(page.getByText('app/api/users/[id]/route.ts')).toBeVisible()
})

test('request detail renders db child spans and an n+1 warning banner', async ({ page }) => {
  await page.goto('/#/requests/seed-4')
  await expect(page.getByTestId('span-detail-title')).toContainText('GET /api/users/4')
  await expect(page.getByTestId('n-plus-one-banner')).toBeVisible()
  await expect(page.getByTestId('n-plus-one-banner')).toContainText('n+1: 6×')
  const dbRows = page.getByTestId('waterfall-row-db')
  await expect(dbRows).toHaveCount(7)
  await expect(dbRows.first()).toContainText('postgresql')
})

test('routes view flags the n+1-prone route', async ({ page }) => {
  await page.goto('/#/routes')
  const usersRow = page.locator('tr', { has: page.getByText('/api/users/:id') })
  await expect(usersRow.getByTestId('n-plus-one-indicator')).toContainText('1')
})

test('command palette opens and navigates', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('connection')).toBeVisible()
  await page.keyboard.press('ControlOrMeta+k')
  await page.getByTestId('palette-input').fill('load')
  await page.keyboard.press('Enter')
  await expect(page).toHaveURL(/#\/load/)
})

test('load view exports config code', async ({ page }) => {
  await page.goto('/#/load')
  await expect(page.getByTestId('config-code')).toContainText("import { defineConfig } from 'apiscope'")
  await expect(page.getByTestId('config-code')).toContainText('"baseUrl": "http://localhost:3000"')
  await page.getByLabel('expected status').fill('2xx, 404')
  await expect(page.getByTestId('config-code')).toContainText('"expectStatus": [')
  await expect(page.getByTestId('config-code')).toContainText('404')
  await page.getByLabel('expected status').fill('abc')
  await expect(page.getByText('not a status: abc')).toBeVisible()
})

test('settings panel shows the resolved config and the old config url opens it', async ({ page }) => {
  await page.goto('/#/config')
  await expect(page).toHaveURL(/#\/now$/)
  await expect(page.getByTestId('settings-panel')).toBeVisible()
  await expect(page.getByTestId('config-json')).toContainText('4655')
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('settings-panel')).toBeHidden()
})

test('old urls redirect to the new areas', async ({ page }) => {
  await page.goto('/#/inspector/seed-0')
  await expect(page).toHaveURL(/#\/requests\/seed-0$/)
  await expect(page.getByTestId('span-detail-title')).toContainText('GET /api/users/0')
  await page.goto('/#/insights')
  await expect(page).toHaveURL(/#\/now$/)
  await page.goto('/#/runs')
  await expect(page).toHaveURL(/#\/load$/)
  await page.goto('/#/dependencies')
  await expect(page).toHaveURL(/#\/system\/dependencies$/)
  await page.goto('/#/flamegraph')
  await expect(page).toHaveURL(/#\/system\/profile$/)
})

test('a route opens its detail and hands off to a prefilled load test', async ({ page }) => {
  await page.goto('/#/routes')
  await page.locator('tr', { has: page.getByText('/api/users/:id') }).getByRole('link').click()
  await expect(page.getByTestId('route-detail')).toBeVisible()
  await expect(page.getByTestId('route-histogram')).toBeVisible()
  await expect(page.getByTestId('route-slowest').getByRole('link').first()).toHaveAttribute('href', /#\/requests\//)
  await page.getByTestId('load-test-route').click()
  await expect(page).toHaveURL(/#\/load$/)
  await expect(page.getByTestId('config-code')).toContainText('"method": "GET"')
  await expect(page.getByTestId('config-code')).toContainText('/api/users/')
})

test('glow can be switched off in settings and persists', async ({ page }) => {
  await page.goto('/#/now')
  await page.getByTestId('open-settings').click()
  await page.getByRole('group', { name: 'glow' }).getByRole('button', { name: 'Off' }).click()
  await expect(page.locator('html')).toHaveAttribute('data-glow', 'off')
  await page.reload()
  await expect(page.locator('html')).toHaveAttribute('data-glow', 'off')
})

test('every area is reachable from the softkeys', async ({ page }) => {
  await page.goto('/#/now')
  for (const [label, pattern] of [
    ['Requests', /#\/requests$/],
    ['Routes', /#\/routes$/],
    ['Load', /#\/load$/],
    ['System', /#\/system$/],
    ['Now', /#\/now$/]
  ] as const) {
    await page.getByRole('navigation', { name: 'areas' }).first().getByRole('link', { name: label }).click()
    await expect(page).toHaveURL(pattern)
  }
})
