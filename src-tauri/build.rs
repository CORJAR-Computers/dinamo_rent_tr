fn main() {
    tauri_build::build();

    // Desde tauri-build 2.8 el resource con el manifest de la app (Common
    // Controls v6) se enlaza en TODOS los targets, también los de test, así que
    // los binarios de test ya arrancan sin contenedores propios. No añadir aquí
    // /MANIFEST:EMBED: duplicaría el recurso MANIFEST (CVTRES CVT1100).
}
