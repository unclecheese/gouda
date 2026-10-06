import { render } from 'solid-js/web'
import '@gouda/ui/base.css'
import { ServiceProvider } from './api/service.tsx'
import { App } from './App.tsx'

render(() => (
  <ServiceProvider>
    <App />
  </ServiceProvider>
), document.getElementById('root')!)
