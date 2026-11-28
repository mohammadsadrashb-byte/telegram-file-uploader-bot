# Bot de Subida de Archivos para Telegram 🚀

> Una plataforma de entrega de archivos para Telegram de nivel profesional, ejecutada por completo en el edge — sin servidores, sin bases de datos que administrar y sin sondeos inactivos.

**Read in English:** [README.md](../README.md) · **فارسی:** [README.fa.md](README.fa.md) · **العربية:** [README.ar.md](README.ar.md)

## ✨ Funciones

| Función | Cómo funciona |
|---|---|
| **Membresía forzosa del canal** | Los usuarios deben unirse a todos los canales configurados antes de recibir un archivo. La membresía se verifica en vivo con `getChatMember`. |
| **Entrega por enlace profundo** | Cada archivo tiene un enlace como `t.me/<bot>?start=<code>` — compártelo en un canal y el usuario recibe el archivo con un toque. |
| **Paquetes de archivos** | Varios archivos pueden compartir un código y entregarse juntos. |
| **Archivos más recientes** | Un botón muestra los 8 archivos más recientes con sus fechas de subida. |
| **Autoeliminación en 61 segundos** | Cada mensaje entregado tiene su propia alarma de Durable Object: exactamente 61 s después del envío, el mensaje se elimina y se ofrece un botón de descarga. Sin cron, sin trabajo inactivo. |
| **Límite de velocidad exacto** | Más de 120 solicitudes en 4 minutos → silencio de 2 minutos. Dos silencios en 10 minutos → silencio permanente + alerta a los administradores. El conteo se hace en un Durable Object por usuario, porque KV pierde incrementos bajo carga. |
| **Moderación de administradores** | `/ban`, `/unban`, `/banned`, `/muted`, `/unmute`, `/users`, `/list`, `/del` — solo para administradores e invisibles para los demás. |
| **Difusión** | Responde a cualquier mensaje con `/broadcast` y se copiará a todos los usuarios del bot, con un resumen de enviados/fallidos. |
| **Conmutación por error** | Cada alta, baja o bloqueo se sincroniza con un worker de reserva, así el webhook puede moverse a otra cuenta de Cloudflare sin perder archivos. |
| **Privacidad por diseño** | Solo chats privados: el bot abandona los grupos de inmediato. Ningún mensaje nombra al propietario ni a los administradores. |

## 🏗️ Arquitectura

```
Telegram ──webhook──▶ Cloudflare Worker (src/index.js)
                          │
                          ├─▶ KV (FILES)          archivos, usuarios, bloqueos, silencios
                          ├─▶ Deleter DO          una alarma por mensaje (61 s)
                          ├─▶ RateLimiter DO      conteo exacto por usuario
                          └─▶ Worker de reserva   replicación /sync
```

## ⚡ Inicio rápido

```bash
npx wrangler kv namespace create FILES
npx wrangler secret put BOT_TOKEN
npx wrangler secret put WEBHOOK_SECRET
npx wrangler deploy
curl "https://<your-worker>.workers.dev/setup?secret=<WEBHOOK_SECRET>"
```

## 📄 Licencia

MIT — véase [LICENSE](../LICENSE).
