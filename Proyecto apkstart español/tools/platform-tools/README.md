# adb portátil

Descomprime Android platform-tools en esta carpeta (debe aparecer `adb.exe`) y ApkStart lo usará con prioridad:

```
tools/platform-tools/
└─ adb.exe
```

Dirección de descarga: https://developer.android.com/tools/releases/platform-tools

Si esta carpeta está vacía, ApkStart probará, por este orden:

1. La ruta de adb indicada manualmente en Ajustes
2. Esta carpeta
3. `%LOCALAPPDATA%\Android\Sdk\platform-tools\adb.exe`
4. El adb que incluyen los emuladores habituales (LDPlayer / MuMu / BlueStacks)
5. El PATH del sistema
