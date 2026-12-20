import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './styles.css'
import App from './App.jsx'
import { applyTheme, getThemePref } from './theme.js'

applyTheme(getThemePref()) // before first paint to avoid a theme flash

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
