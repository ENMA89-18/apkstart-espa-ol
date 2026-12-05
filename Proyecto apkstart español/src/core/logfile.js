'use strict';
/**
 * Escritura de registro ligera + rotación.
 *
 * Antes app.log / emulator.log eran puro append y con el uso prolongado crecían sin parar:
 * el registro del kernel de cada arranque del emulator ya son decenas de KB; si se abre y se cierra una docena de veces al día, además de la salida
 * verbose de qemu, en unos meses son cientos de MB — así es como el disco se va llenando en silencio.
 * Aquí se rota por tamaño y solo se conserva una copia .1.log; el límite lo controla el «límite del registro» de Ajustes.
 */
const fs = require('fs');
const path = require('path');

const counters = new Map();

function rotate(file, limitKB) {
  try {
    const st = fs.statSync(file);
    if (st.size < limitKB * 1024) return false;
    const bak = file.replace(/\.log$/i, '.1.log');
    // Si el nombre del archivo no termina en .log, bak sería igual que el archivo original: primero borrar y luego rename dejaría el registro borrado.
    // Se omite expresamente este caso límite: es preferible que el registro sea algo más grande a perderlo.
    if (path.resolve(bak) === path.resolve(file)) return false;
    try { fs.rmSync(bak, { force: true }); } catch (_) { /* ignore */ }
    fs.renameSync(file, bak);
    return true;
  } catch (_) {
    return false;
  }
}

/**
 * @param {string} file registro de destino
 * @param {string} line el contenido de una línea (se añade automáticamente el salto de línea)
 * @param {number} [limitKB] si se supera este tamaño se rota
 */
function append(file, line, limitKB = 2048) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const n = (counters.get(file) || 0) + 1;
    counters.set(file, n);
    // Se comprueba una vez en cada inicio de proceso y después cada 200 líneas (statSync es muy barato, pero no hace falta hacerlo en cada línea)
    if (n === 1 || n % 200 === 0) rotate(file, Math.max(256, Number(limitKB) || 2048));
    fs.appendFileSync(file, line.endsWith('\n') ? line : `${line}\n`);
    return true;
  } catch (_) {
    return false;
  }
}

/** Limpieza al iniciar: primero se rotan los registros demasiado grandes (sin mirar el contador) */
function trimNow(file, limitKB = 2048) {
  return rotate(file, Math.max(256, Number(limitKB) || 2048));
}

module.exports = { append, rotate, trimNow };
