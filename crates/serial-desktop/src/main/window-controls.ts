import { screen, type BrowserWindow, type BrowserWindowConstructorOptions, type Point } from 'electron'
import type { WindowAction, WindowDragPhase } from '../shared/contracts'

export const titleBarOptions: BrowserWindowConstructorOptions = process.platform === 'darwin'
  ? { titleBarStyle: 'hidden' }
  : { frame: false, autoHideMenuBar: true }

export function installWindowControls(target: BrowserWindow): void {
  if (process.platform === 'darwin') target.setWindowButtonVisibility(false)
  const contents = target.webContents
  const inFullScreen = () => target.isFullScreen() || (process.platform === 'darwin' && target.isSimpleFullScreen())
  let lastState = inFullScreen()
  const notifyState = () => {
    const state = inFullScreen()
    if (state !== lastState) contents.send('window:fullscreen', state)
    lastState = state
  }
  if (process.platform === 'win32') {
    // Native caption drags are handled by Windows. Client-area drags reach us from the title bar.
    let offset: Point | undefined
    target.on('blur', () => { offset = undefined })
    contents.ipc.on('window:drag', (event, phase: WindowDragPhase) => {
      if (event.senderFrame !== contents.mainFrame) return
      if (phase === 'end' || inFullScreen() || !target.isFocused() || !target.isMovable()) {
        offset = undefined
        return
      }
      const cursor = screen.getCursorScreenPoint()
      if (phase === 'begin') {
        const bounds = target.getBounds()
        const width = target.isMaximized() ? target.getNormalBounds().width : bounds.width
        offset = { x: Math.round((cursor.x - bounds.x) * width / bounds.width), y: cursor.y - bounds.y }
      } else if (phase === 'move' && offset) {
        if (target.isMaximized()) target.unmaximize()
        const x = cursor.x - offset.x, y = cursor.y - offset.y
        const [left, top] = target.getPosition()
        if (x !== left || y !== top) target.setPosition(x, y)
      }
    })
  }
  contents.ipc.handle('window:is-fullscreen', inFullScreen)
  contents.ipc.on('window:action', (event, action: WindowAction) => {
    if (event.senderFrame !== contents.mainFrame) return
    switch (action) {
      case 'minimize':
        if (process.platform === 'darwin' && target.isSimpleFullScreen()) target.setSimpleFullScreen(false)
        target.minimize()
        break
      case 'toggle-fullscreen':
        if (process.platform === 'darwin' && !target.isFullScreen()) {
          // Keep the console in its current macOS Space.
          target.setSimpleFullScreen(!target.isSimpleFullScreen())
          notifyState()
        } else {
          target.setFullScreen(!target.isFullScreen())
          notifyState()
        }
        break
      case 'close': target.close(); break
    }
  })
  target.on('enter-full-screen', notifyState)
  target.on('leave-full-screen', notifyState)
  if (process.platform === 'darwin') target.on('resize', notifyState)
}
