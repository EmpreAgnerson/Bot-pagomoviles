const express = require('express');
const qrcode = require('qrcode');
const axios = require('axios');
const Papa = require('papaparse');
const pino = require('pino');

console.log('Versión de Node:', process.version);

// ============================================================
// SERVIDOR WEB Y ESTADO DEL BOT
// ============================================================

const app = express();
const port = process.env.PORT || 3000;

let qrBase64 = '';
let isConnected = false;
let estadoConexion = 'Iniciando el bot...';

let intentosConexion = 0;
let reconexionProgramada = false;
let inicioEnCurso = false;
let socketActual = null;

// Conservamos la carpeta de sesión que ya usaba este bot.
const AUTH_FOLDER = 'auth_info_baileys';

app.get('/', (req, res) => {
    res.set('Cache-Control', 'no-store');

    if (isConnected) {
        return res.send(`
            <h1 style="
                font-family:sans-serif;
                text-align:center;
                color:green;
                margin-top:20%;
            ">
                ¡El bot está conectado y funcionando!
            </h1>
        `);
    }

    if (qrBase64) {
        return res.send(`
            <html>
                <body style="
                    display:flex;
                    justify-content:center;
                    align-items:center;
                    height:100vh;
                    background-color:#f0f0f0;
                    font-family:sans-serif;
                ">
                    <div style="
                        text-align:center;
                        background:white;
                        padding:30px;
                        border-radius:10px;
                        box-shadow:0 0 15px rgba(0,0,0,0.2);
                    ">
                        <h2>Escanea este QR con WhatsApp</h2>

                        <img
                            src="${qrBase64}"
                            alt="Código QR"
                            style="width:300px; height:300px; margin:15px 0;"
                        />

                        <p>
                            En WhatsApp entra en
                            Dispositivos vinculados y vincula el dispositivo.
                        </p>
                    </div>
                </body>
            </html>
        `);
    }

    // El texto de estado se muestra como texto, no como HTML.
    return res
        .type('text/plain')
        .send(`Bot desconectado. ${estadoConexion}`);
});

app.listen(port, () => {
    console.log(`Servidor web corriendo en el puerto ${port}`);
});

// ============================================================
// UTILIDAD PARA INTERPRETAR MONTOS
// ============================================================

// Se conserva la lógica del código original.
function parseMonto(montoStr) {
    if (!montoStr) return NaN;

    let limpio = String(montoStr)
        .trim()
        .replace(/[^\d.,]/g, '');

    if (!limpio) return NaN;

    const lastDot = limpio.lastIndexOf('.');
    const lastComma = limpio.lastIndexOf(',');

    if (lastDot !== -1 && lastComma !== -1) {
        if (lastComma > lastDot) {
            limpio = limpio.replace(/\./g, '').replace(',', '.');
        } else {
            limpio = limpio.replace(/,/g, '');
        }
    } else if (lastComma !== -1) {
        if (limpio.length - lastComma <= 3) {
            limpio = limpio.replace(',', '.');
        } else {
            limpio = limpio.replace(',', '');
        }
    } else if (lastDot !== -1) {
        if (limpio.length - lastDot > 3) {
            limpio = limpio.replace(/\./g, '');
        }
    }

    return parseFloat(limpio);
}

// ============================================================
// VERSIÓN DE WHATSAPP
// ============================================================

function obtenerVersionConfigurada() {
    const valor = process.env.WA_VERSION;

    if (!valor || !valor.trim()) {
        console.log(
            'WA_VERSION no está configurada. ' +
            'Se usará la versión por defecto de Baileys.'
        );
        return undefined;
    }

    const texto = valor.trim();

    // Acepta los formatos:
    // 2,3000,1056412653
    // 2.3000.1056412653
    if (!/^\d+\s*[,\.]\s*\d+\s*[,\.]\s*\d+$/.test(texto)) {
        throw new Error(
            'WA_VERSION no tiene un formato válido. ' +
            'Usa tres números separados por comas, por ejemplo: ' +
            '2,3000,1056412653'
        );
    }

    const version = texto
        .split(/[,\.]/)
        .map((parte) => Number(parte.trim()));

    if (
        version.length !== 3 ||
        version.some((numero) => !Number.isSafeInteger(numero))
    ) {
        throw new Error(
            'WA_VERSION contiene números inválidos. Revisa la variable en Render.'
        );
    }

    console.log(
        `Versión de WhatsApp configurada: ${version.join('.')}`
    );

    return version;
}

// ============================================================
// RECONEXIÓN
// ============================================================

function programarReconexion(codigo) {
    if (reconexionProgramada) return;

    reconexionProgramada = true;
    intentosConexion += 1;

    let esperaSegundos;

    if (codigo === 405) {
        // Para error 405: entre 1 y 10 minutos.
        esperaSegundos = Math.min(intentosConexion * 60, 600);
    } else {
        // Para otros errores: entre 15 segundos y 2 minutos.
        esperaSegundos = Math.min(intentosConexion * 15, 120);
    }

    estadoConexion =
        `Conexión cerrada. Reintentando en ${esperaSegundos} segundos.`;

    console.log(
        `Próximo intento de conexión en ${esperaSegundos} segundos.`
    );

    setTimeout(() => {
        reconexionProgramada = false;

        connectToWhatsApp().catch((error) => {
            console.error(
                'No se pudo iniciar WhatsApp:',
                error.message
            );

            programarReconexion();
        });
    }, esperaSegundos * 1000);
}

// ============================================================
// BÚSQUEDA DE PAGOS MÓVILES
// ============================================================

async function procesarMensaje(sock, msg) {
    if (!msg.message || msg.key.fromMe) return;

    const remoteJid = msg.key.remoteJid;

    const msgText =
        msg.message.conversation ||
        msg.message.extendedTextMessage?.text ||
        msg.message.imageMessage?.caption ||
        '';

    const msgLower = msgText.toLowerCase();

    if (!msgLower.includes('verificar')) return;

    const refMatch =
        msgLower.match(/r\s*(\d+)/i) ||
        msgLower.match(/(?:ref|referencia)?\s*(\d{4,})/i);

    if (!refMatch) return;

    const refBuscada = refMatch[1];
    const msgSinRef = msgLower.replace(refMatch[0], '');
    const amountMatch = msgSinRef.match(/([\d.,]+)\s*(?:bs|ves)/i);

    if (!amountMatch) return;

    const montoOriginalStr = amountMatch[1];
    const montoBuscadoNum = parseMonto(montoOriginalStr);

    // Se conserva la hoja y la primera pestaña del código original.
    const sheetId = '14bLRZ31MdiAT4N-v5ZbymSsHr4cd06ePaA22gmZSTlU';

    const csvUrl =
        `https://docs.google.com/spreadsheets/d/${sheetId}` +
        '/export?format=csv&gid=0';

    try {
        const response = await axios.get(csvUrl);

        const parsed = Papa.parse(response.data, {
            header: true,
            skipEmptyLines: true,
            transformHeader: (header) => header.trim().toLowerCase()
        });

        let pagoEncontrado = null;

        for (const fila of parsed.data) {
            const refEnHoja = String(fila['referencia'] || '')
                .trim()
                .replace(/'/g, '');

            const montoEnHojaNum = parseMonto(fila['monto']);

            const coincideRef =
                refEnHoja.endsWith(refBuscada) ||
                refEnHoja === refBuscada;

            const coincideMonto =
                !isNaN(montoBuscadoNum) &&
                !isNaN(montoEnHojaNum)
                    ? Math.abs(montoBuscadoNum - montoEnHojaNum) < 0.01
                    : false;

            if (coincideRef && coincideMonto) {
                pagoEncontrado = {
                    fecha: fila['fecha'] || 'Fecha no registrada',
                    monto: fila['monto'] || montoOriginalStr,
                    referencia: refEnHoja,
                    banco:
                        fila['banco receptor'] &&
                        fila['banco receptor'].trim() !== ''
                            ? fila['banco receptor']
                            : 'Desconocido'
                };

                break;
            }
        }

        if (pagoEncontrado) {
            await sock.sendMessage(
                remoteJid,
                {
                    text:
                        `*Si, hay un pago movil registrado con la fecha ` +
                        `${pagoEncontrado.fecha} con el monto ` +
                        `${pagoEncontrado.monto} Bs, el numero de referencia ` +
                        `${pagoEncontrado.referencia} al banco ` +
                        `${pagoEncontrado.banco}*`
                },
                { quoted: msg }
            );
        } else {
            await sock.sendMessage(
                remoteJid,
                {
                    text:
                        '*No, no existe un pago movil registrado con la ' +
                        'referencia y monto indicados*'
                },
                { quoted: msg }
            );
        }
    } catch (apiError) {
        console.error(
            'Error consultando la hoja o respondiendo:',
            apiError.message
        );

        await sock.sendMessage(
            remoteJid,
            {
                text:
                    'Hubo un error temporal conectando a la base de datos. ' +
                    'Por favor, intenta de nuevo.'
            },
            { quoted: msg }
        );
    }
}

// ============================================================
// CONEXIÓN CON WHATSAPP
// ============================================================

async function connectToWhatsApp() {
    if (inicioEnCurso) return;

    inicioEnCurso = true;

    try {
        // Baileys 6.7.24 usa módulos ES.
        // La importación dinámica permite mantener este archivo con require.
        const baileys = await import('@whiskeysockets/baileys');

        const makeWASocket = baileys.default;
        const { useMultiFileAuthState, DisconnectReason } = baileys;

        const version = obtenerVersionConfigurada();

        const { state, saveCreds } =
            await useMultiFileAuthState(AUTH_FOLDER);

        const configuracion = {
            auth: state,
            printQRInTerminal: false,
            logger: pino({ level: 'silent' })
        };

        if (version) {
            configuracion.version = version;
        }

        console.log('Iniciando conexión con WhatsApp...');

        const sock = makeWASocket(configuracion);
        socketActual = sock;

        sock.ev.on('creds.update', () => {
            saveCreds().catch((error) => {
                console.error(
                    'Error al guardar las credenciales:',
                    error.message
                );
            });
        });

        sock.ev.on('connection.update', async (update) => {
            // Ignoramos eventos de un socket anterior.
            if (sock !== socketActual) return;

            try {
                const { connection, lastDisconnect, qr } = update;

                if (qr) {
                    const imagenQR = await qrcode.toDataURL(qr);

                    if (sock !== socketActual) return;

                    qrBase64 = imagenQR;
                    estadoConexion = 'Esperando que escanees el QR.';
                    console.log('QR generado. Abre la página del servicio.');
                }

                if (connection === 'connecting') {
                    estadoConexion = 'Conectando con WhatsApp...';
                    console.log('Estado de conexión: connecting');
                }

                if (connection === 'close') {
                    isConnected = false;
                    qrBase64 = '';
                    socketActual = null;

                    const error = lastDisconnect?.error;
                    const codigo = error?.output?.statusCode;

                    console.error(
                        `Conexión cerrada. Código: ${codigo ?? 'desconocido'}`
                    );

                    if (error?.message) {
                        console.error(
                            `Detalle de desconexión: ${error.message}`
                        );
                    }

                    if (codigo === DisconnectReason.loggedOut) {
                        estadoConexion =
                            'La sesión de WhatsApp fue cerrada. ' +
                            'Revisa los registros antes de volver a vincular.';

                        console.error(
                            'La sesión fue cerrada. ' +
                            'No se volverá a intentar automáticamente.'
                        );

                        return;
                    }

                    if (codigo === 405) {
                        console.error(
                            'Error 405: WhatsApp rechazó la conexión. ' +
                            'Se esperará antes de reintentar.'
                        );
                    }

                    programarReconexion(codigo);
                }

                if (connection === 'open') {
                    isConnected = true;
                    qrBase64 = '';
                    intentosConexion = 0;
                    estadoConexion = 'Conectado a WhatsApp.';

                    console.log('¡Bot conectado a WhatsApp!');
                }
            } catch (error) {
                console.error(
                    'Error procesando el estado de conexión:',
                    error.message
                );
            }
        });

        sock.ev.on('messages.upsert', async (evento) => {
            if (sock !== socketActual) return;

            try {
                // Conservamos el comportamiento del código original:
                // procesar el primer mensaje recibido en el evento.
                const msg = evento.messages?.[0];

                if (!msg) return;

                await procesarMensaje(sock, msg);
            } catch (error) {
                console.error(
                    'Error crítico procesando mensaje:',
                    error
                );
            }
        });
    } finally {
        inicioEnCurso = false;
    }
}

// ============================================================
// INICIO
// ============================================================

connectToWhatsApp().catch((error) => {
    console.error(
        'No se pudo iniciar WhatsApp:',
        error.message
    );

    programarReconexion();
});
