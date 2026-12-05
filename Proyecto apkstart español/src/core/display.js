'use strict';
/**
 * Parte de cálculo puro de la adaptación de pantalla (se puede probar con pruebas unitarias, no depende de Electron / adb).
 *  - Pantalla completa: la resolución de Android se alinea con el área de trabajo del monitor, y el contenido se ajusta solo;
 *  - Ventana: se mantiene el preajuste vertical, y cuando el usuario arrastra la ventana Qt escala automáticamente, anotando el tamaño en los metadatos de la aplicación.
 */
function densityFor(w, h, manual) {
  if (manual > 0) return Math.max(120, Math.min(640, Math.round(manual)));
  return Math.max(200, Math.min(480, Math.round(Math.min(w, h) / 2.57)));
}

function portraitSize(str) {
  const m = /^(\d{3,4})x(\d{3,4})$/i.exec(String(str || ''));
  if (!m) return { w: 900, h: 1600 };
  const w = Number(m[1]);
  const h = Number(m[2]);
  return (h > w && w >= 320 && h >= 480) ? { w, h } : { w: 900, h: 1600 };
}

function defaultBounds(area) {
  const h = Math.round((area.h || 1080) * 0.84);
  const w = Math.round(h * 9 / 16);
  return {
    x: Math.round((area.x || 0) + ((area.w || 1920) - w) / 2),
    y: Math.round((area.y || 0) + ((area.h || 1080) - h) / 2),
    w, h,
  };
}

/**
 * Pantalla completa = llenar la altura de la pantalla y centrar horizontalmente.
 * La proporción de aspecto de la ventana del emulador queda bloqueada por el LCD al arrancar (9:16), y un SW_MAXIMIZE directo solo da
 * una ventana pegada a la izquierda y de ancho inalterado; calculando la altura según la proporción para llenar y centrando después, visualmente es
 * «la aplicación ocupa toda la pantalla», y la imagen no se deforma.
 */
function fullscreenBounds(portrait, area) {
  const p = portraitSize(portrait);
  const ratio = p.w / p.h;
  const h = Math.max(320, Math.round(area.h || 1080));
  const w = Math.max(240, Math.round(h * ratio));
  return {
    x: Math.round((area.x || 0) + ((area.w || 1920) - w) / 2),
    y: Math.round(area.y || 0),
    w, h,
  };
}

/**
 * Resolución del lado Android: en los dos modos se mantiene el preajuste vertical.
 * Motivo: la proporción de aspecto de la ventana del emulador ya se bloquea con el tamaño del LCD al arrancar (en las pruebas, tras cambiarlo a 1920x1080
 * la ventana seguía aceptando solo 9:16, y la imagen metida dentro dejaba bordes negros o se deformaba). Por eso «pantalla completa» = maximizar la ventana
 * llenando la pantalla, «ventana» = vertical que se puede estirar libremente, y ambos comparten la misma resolución de Android,
 * con lo que al cambiar no hace falta reiniciar el entorno, ni la aplicación se vuelve a maquetar.
 */
function sizeFor(mode, portrait, area) {
  return portraitSize(portrait);
}

module.exports = { densityFor, portraitSize, defaultBounds, fullscreenBounds, sizeFor };
