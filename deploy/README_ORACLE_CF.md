# QuantOptionsTerminal en OCI con Cloudflare Access

Usá `qot.example.com` como nombre ilustrativo y reemplazalo por el host de tu zona de Cloudflare. Docker Compose es la ruta para `VM.Standard.A1.Flex` (ARM64). En `VM.Standard.E2.1.Micro` (AMD64, 1 GB), compilá en otra máquina Linux AMD64 y usá el servicio `systemd` del repositorio.

## 1. Crear la VM

1. En la región principal de la cuenta, elegí una imagen Linux compatible con la arquitectura y una forma con la etiqueta **Always Free eligible**. En A1.Flex, verificá la capacidad disponible y la cuota de tu cuenta en la consola antes de elegir OCPU y memoria. [Recursos Always Free de OCI](https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm)
2. Dejá **cero reglas de ingreso** para 80, 443, 8080 y 8787 tanto en la lista de seguridad y el NSG de OCI como en el firewall de la VM. Para administrar la VM, usá OCI Bastion o SSH con llave desde una IP administrativa restringida.
3. Permití DNS y salida HTTPS para instalación y feeds. `cloudflared` necesita salida a Cloudflare por TCP y UDP 7844. [Firewall para Cloudflare Tunnel](https://developers.cloudflare.com/tunnel/configuration/#firewall-rules)

## 2. Configurar Cloudflare Access y Tunnel

1. En Cloudflare Zero Trust, habilitá **One-time PIN** como método de inicio de sesión. Creá primero una aplicación Access de tipo **Self-hosted** para todo `qot.example.com`. Agregá una política **Allow** que incluya únicamente las direcciones de correo autorizadas. [Aplicaciones self-hosted de Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/)
2. Creá un túnel administrado desde el panel y guardá su token en el archivo protegido del paso siguiente. Creá la ruta pública `qot.example.com` con servicio HTTP `http://qot-web:8080` en Docker o `http://127.0.0.1:8080` en la variante `systemd`.
3. En los parámetros de origen de la ruta, activá **Protect with Access** y seleccioná la aplicación del primer paso. Verificá que la ruta cubra también `/api/*` y `/ws`. [Validación en el conector Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/#3-validate-the-access-token)

## 3. Guardar la configuración fuera de Git

Creá el directorio y los archivos como `root`. Usá `sudoedit` para ingresar las credenciales del servidor en `/etc/qot/.env` y el token del túnel en su archivo independiente.

```bash
sudo install -d -m 0700 /etc/qot
sudo touch /etc/qot/.env /etc/qot/.env.compose
sudo chmod 600 /etc/qot/.env /etc/qot/.env.compose
sudoedit /etc/qot/.env
sudoedit /etc/qot/.env.compose
```

En `.env.compose`, configurá `QOT_ENV_FILE=/etc/qot/.env` y `ALLOWED_ORIGINS=https://qot.example.com`. Agregá allí `CLOUDFLARE_TUNNEL_TOKEN` con el valor del panel. La aplicación recibe su `.env` y el origen permitido desde Compose. El conector recibe su token por `TUNNEL_TOKEN`. Cada entrada de `ALLOWED_ORIGINS` es un origen HTTP(S) separado por comas, con esquema, host y puerto si corresponde.

## 4. Arrancar con Docker en A1.Flex

Instalá Docker Engine con los plugins Compose y Buildx. Usá un checkout limpio del repositorio en la VM como contexto de compilación. Ejecutá desde la raíz de ese checkout. [Instalación de Docker Engine en Ubuntu](https://docs.docker.com/engine/install/ubuntu/)

```bash
qot_compose() {
  sudo docker compose --env-file /etc/qot/.env.compose -f deploy/docker-compose.oracle.yml "$@"
}
qot_compose config --quiet
qot_compose up -d --build
qot_compose ps
```

Los tres servicios comparten la red interna. El servidor y `cloudflared` tienen además salida por `qot_egress`. Los puertos de Nginx y Node quedan dentro de Docker. Mantené una réplica de `qot-server` para que `pit_ledgers` tenga un único escritor.

Si necesitás el intérprete y los scripts del puente BMB dentro de la imagen, agregá `ENABLE_BMB_PYTHON=1` a `.env.compose` y reconstruí `qot-server`. El puente BMB requiere su propia instalación y configuración para prestar servicio.

## 5. Arrancar con systemd en E2.1.Micro

1. En Linux AMD64 con Node.js 22.12 o superior, ejecutá `npm ci`, `npm run build:server`, `npm --prefix web ci` y `npm --prefix web run build`. Transferí a la VM el directorio `dist/` completo, `web/dist/`, los dos manifiestos npm de la raíz y los archivos de despliegue. La VM necesita Node en `/usr/bin/node`, Nginx y el binario `cloudflared` en `/usr/bin/cloudflared` o la ruta que indiques en su servicio. El directorio completo `dist/` conserva las dependencias ESM que importa `dist/server/index.js`.
2. En la VM dedicada, desde la carpeta que contiene los artefactos, instalá la aplicación y las unidades. Si el usuario `qot` ya existe, reutilizalo.

```bash
id qot >/dev/null 2>&1 || sudo useradd --system --user-group --no-create-home qot
sudo install -d -m 0755 /opt/qot /opt/qot/web
sudo install -d -o qot -g qot -m 0750 /opt/qot/data /opt/qot/.cache
sudo cp -a dist /opt/qot/
sudo cp -a web/dist /opt/qot/web/
sudo install -m 0644 package.json package-lock.json /opt/qot/
sudo npm --prefix /opt/qot ci --omit=dev
sudo install -m 0644 deploy/qot-server.service /etc/systemd/system/qot-server.service
```

3. En `/etc/qot/.env` agregá `ALLOWED_ORIGINS=https://qot.example.com` y `DISABLE_WARMUP=1` para reducir el consumo al arrancar en la VM de 1 GB. Conservá permisos `600`. Configurá Nginx en loopback para usar el servidor local. En Ubuntu, deshabilitá el sitio de bienvenida si está habilitado.

```bash
sed -e 's|listen 8080;|listen 127.0.0.1:8080;|' \
    -e 's|http://qot-server:8787|http://127.0.0.1:8787|g' \
    -e 's|/usr/share/nginx/html|/opt/qot/web/dist|' \
    deploy/nginx.conf | sudo tee /etc/nginx/conf.d/qot.conf >/dev/null
if [ -L /etc/nginx/sites-enabled/default ]; then
  sudo unlink /etc/nginx/sites-enabled/default
fi
sudo nginx -t
sudo systemctl daemon-reload
sudo systemctl enable --now qot-server nginx
sudo systemctl reload nginx
```

4. Guardá el valor `TUNNEL_TOKEN` en `/etc/qot/.env.cloudflared` con `sudoedit`. Usá la ruta de túnel `http://127.0.0.1:8080` habilitada con Protect with Access.

```bash
sudo touch /etc/qot/.env.cloudflared
sudo chmod 600 /etc/qot/.env.cloudflared
sudoedit /etc/qot/.env.cloudflared
sudo tee /etc/systemd/system/qot-cloudflared.service >/dev/null <<'UNIT'
[Unit]
After=network-online.target nginx.service
Wants=network-online.target

[Service]
DynamicUser=yes
EnvironmentFile=/etc/qot/.env.cloudflared
ExecStart=/usr/bin/cloudflared tunnel --no-autoupdate run
Restart=always
RestartSec=5s

[Install]
WantedBy=multi-user.target
UNIT
sudo systemctl daemon-reload
sudo systemctl enable --now qot-cloudflared
```

## 6. Verificar el despliegue

1. En una ventana privada, abrí `https://qot.example.com`. Comprobá que Access pida autenticarte. Ingresá con un correo autorizado, abrí `https://qot.example.com/api/health` y comprobá `200` con una respuesta JSON.
2. En la pestaña **Network → WS** del navegador autenticado, verificá que `wss://qot.example.com/ws` y el canal `wss://qot.example.com/ws?channel=feeds-health` reciban `101 Switching Protocols` cuando la UI los abre. Revisá que cargue el worker de mercado y se dibujen los gráficos.
3. Desde la red privada, comprobá el 403 de la guarda sin interferencia de la página de inicio de sesión de Access. En Docker, probá a través de Nginx desde `qot-server`.

```bash
qot_compose exec -T qot-server node --input-type=module - <<'JS'
import { get } from 'node:http';
import { randomBytes } from 'node:crypto';
const request = get('http://qot-web:8080/ws?channel=feeds-health', {
  headers: {
    Origin: 'https://not-allowed.invalid',
    Connection: 'Upgrade',
    Upgrade: 'websocket',
    'Sec-WebSocket-Version': '13',
    'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
  },
}, (response) => {
  console.log(response.statusCode);
  response.resume();
  if (response.statusCode !== 403) process.exitCode = 1;
});
request.on('upgrade', (_response, socket) => {
  socket.destroy();
  process.exitCode = 1;
});
JS
```

En `systemd`, verificá desde la VM con `curl` a través del proxy local.

```bash
curl --http1.1 --max-time 5 --silent --output /dev/null --write-out '%{http_code}\n' \
  -H 'Origin: https://not-allowed.invalid' -H 'Connection: Upgrade' \
  -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' \
  -H "Sec-WebSocket-Key: $(openssl rand -base64 16)" \
  'http://127.0.0.1:8080/ws?channel=feeds-health'
```

## 7. Persistencia y copias de seguridad

`qot_data` guarda `/app/data/pit_ledgers/` en Docker. `qot_cache` guarda `/app/.cache`. En el servicio nativo, los directorios viven bajo `/opt/qot`. Conservá los volúmenes al actualizar o recrear los contenedores y evitá `docker compose down -v` en una VM con datos.

Detené el único escritor durante la copia. Protegé el archivo con permisos de usuario, comprobá que `tar -tzf` lo lea y guardalo en almacenamiento privado separado de la VM.

```bash
umask 077
backup="pit-ledgers-$(date -u +%Y%m%dT%H%M%SZ).tar.gz"
qot_compose stop qot-server
backup_status=0
qot_compose run --no-deps --rm -T --entrypoint tar qot-server \
  -C /app/data -czf - pit_ledgers > "$backup" || backup_status=$?
qot_compose start qot-server
test "$backup_status" -eq 0 && tar -tzf "$backup"
```

En la VM con `systemd`, usá `sudo systemctl stop qot-server`, `sudo -u qot tar -C /opt/qot/data -czf - pit_ledgers > "$backup"` y `sudo systemctl start qot-server`. Para restaurar, detené de nuevo el escritor y extraé el respaldo verificado en el directorio persistente como el usuario propietario de los ledgers antes de reiniciarlo.

## 8. Empaquetar offline desde Windows

Una vez compilados servidor y web, ejecutá desde la raíz del repositorio.

```powershell
powershell -NoProfile -ExecutionPolicy RemoteSigned -File deploy/deploy_to_oracle.ps1 -DryRun
powershell -NoProfile -ExecutionPolicy RemoteSigned -File deploy/deploy_to_oracle.ps1
```

El primer comando lista los archivos. El segundo escribe el ZIP y su archivo `.sha256` en `.cache/deploy/`. Verificá en Linux con `sha256sum -c qot-oracle-<fecha>.zip.sha256` desde el directorio que contiene el ZIP. El ZIP incluye `dist/` completo con `dist/server/`, `dist/core/` y `dist/data/`, además de `web/dist/`, los manifiestos npm y `deploy/`. Usá estos artefactos para la instalación nativa del paso 5. Docker se construye desde el checkout completo.
