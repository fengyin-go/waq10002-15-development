import { createApp } from 'vue'

import App from './App.vue'
import router from './router'
import { installTestApi } from './api/test-api'
import './styles/global.css'

installTestApi()

const app = createApp(App)
app.use(router)
app.mount('#app')
