// bmux web theme tokens — mirrored from bmux's built-in `dark` / `light` presets
// (theme.blood). P1.2 seeds CSS custom properties + <meta name="theme-color">;
// live preset cycling and `theme = "auto"` sync land in P2.4.

export const THEMES = {
  dark: {
    isLight: false,
    termBg: '#0f1520', termFg: '#e7effa',
    bg: '#0d121b', panel: '#18202e', panelHi: '#223048',
    border: '#2a364c', fg: '#e7effa', dim: '#8ea1bc', accent: '#7aa2f7',
    working: '#4bc2c5', blocked: '#f0a830', error: '#e85d6b', done: '#56c288', idle: '#5c6f8c',
    statusBg: '#0d121b', statusFg: '#8ea1bc',
    cursorBg: '#7aa2f7', cursorFg: '#0f1520', selection: '#3460a8',
    ansi: ['#1a2232', '#e85d6b', '#56c288', '#f0a830', '#7aa2f7', '#bb9af7', '#4bc2c5', '#c8d6eb',
      '#5c6f8c', '#ff7a87', '#76dda5', '#facc15', '#99bbff', '#d2b8ff', '#73dfe2', '#f5f9ff'],
  },
  light: {
    isLight: true,
    termBg: '#f8fafc', termFg: '#1a2434',
    bg: '#edf1f7', panel: '#e4eaf3', panelHi: '#dae5f7',
    border: '#c5d1e2', fg: '#1a2434', dim: '#4c5e78', accent: '#2e64d6',
    working: '#0f7e83', blocked: '#b86f00', error: '#c73244', done: '#1f8750', idle: '#7788a1',
    statusBg: '#dde5f0', statusFg: '#4c5e78',
    cursorBg: '#2e64d6', cursorFg: '#ffffff', selection: '#2e64d6',
    ansi: ['#1a2434', '#c73244', '#1f8750', '#b86f00', '#2e64d6', '#7c3aed', '#0f7e83', '#4c5e78',
      '#64748b', '#dc2626', '#16a34a', '#ca8a04', '#2563eb', '#9333ea', '#0891b2', '#0f172a'],
  },
}

let mode = 'dark'

export function currentTheme() {
  return mode
}

export function activePalette() {
  return THEMES[mode] || THEMES.dark
}

export function systemPrefersDark() {
  return matchMedia('(prefers-color-scheme: dark)').matches
}

export function applyTheme(next) {
  mode = THEMES[next] ? next : 'dark'
  const t = THEMES[mode]
  const s = document.documentElement.style
  const vars = {
    '--term-bg': t.termBg, '--term-fg': t.termFg, '--bg': t.bg,
    '--panel': t.panel, '--panel-hi': t.panelHi, '--border': t.border,
    '--fg': t.fg, '--dim': t.dim, '--accent': t.accent,
    '--working': t.working, '--blocked': t.blocked, '--error': t.error,
    '--done': t.done, '--idle': t.idle,
    '--status-bg': t.statusBg, '--status-fg': t.statusFg,
    '--cursor-bg': t.cursorBg, '--cursor-fg': t.cursorFg, '--selection': t.selection,
  }
  for (const k in vars) s.setProperty(k, vars[k])
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', t.statusBg)
  document.documentElement.dataset.theme = mode
}
