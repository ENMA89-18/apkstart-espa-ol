; Script NSIS personalizado de ApkStart
; Función: antes de empezar la desinstalación, termina los procesos del entorno que
; puedan seguir residentes en segundo plano; de lo contrario bloquearían archivos de la
; carpeta de instalación, la desinstalación quedaría incompleta y ni siquiera las
; herramientas de borrado de terceros podrían eliminarlos.
;
; Tras salir de ApkStart puede quedar un qemu desacoplado (detached) para que la próxima
; apertura sea instantánea, así que el paso de desinstalación debe limpiarlo por su cuenta.

; Final de la instalación: una capa extra para el icono del escritorio.
; createDesktopShortcut de electron-builder usa su propio flujo CreateShortcuts, que en
; algunos entornos falla (escritorio redirigido por OneDrive, acceso directo revertido por
; un antivirus) y el usuario ve que no hay nada en el escritorio al terminar. Aquí se vuelve
; a escribir con el CreateShortcut nativo de NSIS: $DESKTOP usa SHGetFolderPath y sigue
; correctamente la ruta redirigida del escritorio; es una operación idempotente, así que si
; coincide con la de electron-builder solo sobrescribe el mismo .lnk.
!macro customInstall
  DetailPrint "Creando el acceso directo del escritorio…"
  CreateShortcut "$DESKTOP\ApkStart.lnk" "$INSTDIR\ApkStart.exe" "" "$INSTDIR\ApkStart.exe" 0 \
    SW_SHOWNORMAL "" "ApkStart — ejecuta aplicaciones Android directamente en tu PC"
  CreateDirectory "$SMPROGRAMS\ApkStart"
  CreateShortcut "$SMPROGRAMS\ApkStart\ApkStart.lnk" "$INSTDIR\ApkStart.exe" "" "$INSTDIR\ApkStart.exe" 0 \
    SW_SHOWNORMAL "" "ApkStart — ejecuta aplicaciones Android directamente en tu PC"
!macroend

!macro customUnInstall
  ; Primero se borran los accesos directos creados por el propio instalador (no debe quedar nada aunque ApkStart no esté instalado)
  Delete "$DESKTOP\ApkStart.lnk"
  Delete "$SMPROGRAMS\ApkStart\ApkStart.lnk"
  RMDir "$SMPROGRAMS\ApkStart"

  DetailPrint "Finalizando los procesos residuales de ApkStart…"
  ; /F fuerza el cierre y /T incluye los procesos hijo. Si el proceso no existe, taskkill devuelve 128; se puede ignorar.
  nsExec::Exec 'taskkill.exe /F /T /IM ApkStart.exe'
  nsExec::Exec 'taskkill.exe /F /T /IM qemu-system-x86_64.exe'
  nsExec::Exec 'taskkill.exe /F /T /IM qemu-system-i386.exe'
  nsExec::Exec 'taskkill.exe /F /T /IM emulator.exe'
  nsExec::Exec 'taskkill.exe /F /T /IM emulator-check.exe'
  nsExec::Exec 'taskkill.exe /F /T /IM adb.exe'
  nsExec::Exec 'taskkill.exe /F /T /IM netsimd.exe'
  ; Se da un poco de tiempo para que los procesos terminen de verdad y liberen los identificadores de archivo
  Sleep 1500
!macroend
