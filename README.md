# Onda Verde (web)

Versión para iPhone e iPad sin App Store ni Mac. Se abre en Safari, usa la cámara y el GPS, y guarda todo en el dispositivo.
Pensada para iOS/iPadOS 26 (WebGPU); en versiones anteriores usa el procesador, con un modelo más pequeño y menos alcance.

## Publicar

Es una web estática sin compilación: sube el contenido de esta carpeta a cualquier alojamiento con **HTTPS**
(Safari no da acceso a la cámara sin él). Hay un archivo de 28 MB: comprueba que el alojamiento lo admite (GitHub Pages, sí).

## Instalar en el iPhone o iPad

1. Abre la dirección en Safari, Compartir › Añadir a pantalla de inicio. Ábrela siempre desde ese icono: los datos de
   Safari y los del icono pueden ir por separado, y Safari puede borrar los suyos si pasan días sin usarla.
2. Con wifi, pulsa *Descargar detector* (48 MB, una vez).
3. Permite cámara y ubicación **precisa**.

El iPad necesita ser Wi-Fi + Cellular: el modelo solo Wi-Fi no tiene GPS.

## Archivos

`core.js` motor · `session.js` lógica del viaje · `camera.js` y `vision-worker.js` cámara y detector · `store.js` datos ·
`app.js` interfaz · `demo.js` demostración · `sw.js` uso sin conexión (sube `VERSION` al publicar cambios).

Pruebas: `npm test` (Node 22 o posterior, sin dependencias).

## Privacidad y licencias

Las imágenes no se guardan ni se envían. Solo salen del dispositivo las peticiones del mapa a OpenStreetMap, que revelan
la zona que miras. Modelos YOLO11 de Ultralytics (AGPL-3.0): si la web es pública, publica también su código.
ONNX Runtime Web (MIT), Leaflet (BSD-2), mapas © OpenStreetMap.

## Límites

La recomendación es orientativa: mandan el semáforo real, la señalización y el tráfico. No sirve en semáforos con sensores
o tiempos variables, puede confundir semáforos de peatones, de giro o de calles paralelas, y no conoce los límites de velocidad.
