import React from 'react'
import ReactDOM from 'react-dom'
import '@tiny-devkit/devtool-simulator/styles.css'
import './styles.css'
import LauncherApp from './LauncherApp'
import WorkbenchApp from './WorkbenchApp'
import { mountDesktopDevtoolsShell } from '../renderer/bootstrap'

const params = new URLSearchParams(window.location.search)
const view = params.get('view') || 'workbench'
const root = document.getElementById('root')

if (root) {
  if (view === 'raw-surface') {
    mountDesktopDevtoolsShell({ mountElement: root })
  } else if (view === 'launcher') {
    ReactDOM.render(<LauncherApp />, root)
  } else {
    ReactDOM.render(<WorkbenchApp />, root)
  }
}
