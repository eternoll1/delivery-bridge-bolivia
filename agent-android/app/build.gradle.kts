// APK sin dependencias externas: solo el framework de Android (UiAutomation)
// y la biblioteca estándar de Kotlin.
plugins {
    id("com.android.application")
}

android {
    namespace = "bo.deliverybridge.agent"
    compileSdk = 37

    defaultConfig {
        applicationId = "bo.deliverybridge.agent"
        minSdk = 26
        targetSdk = 34
        versionCode = 1
        versionName = "0.1.0"
    }
    buildTypes {
        // Uso interno: se firma con la clave de depuración local.
        getByName("debug") { isMinifyEnabled = false }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}
