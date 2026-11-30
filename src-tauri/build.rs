fn main() {
    tauri_build::build();

    // Desde tauri-build 2.8 el manifest de Common Controls v6 también se enlaza
    // en los binarios de test: no añadir /MANIFEST:EMBED aquí (duplicaría el
    // recurso MANIFEST y el enlazado fallaría con CVTRES CVT1100).
}
