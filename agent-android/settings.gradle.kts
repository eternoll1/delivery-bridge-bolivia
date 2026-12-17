// Delivery Agent: APK auxiliar de SOLO LECTURA para Delivery Bridge Bolivia.
pluginManagement {
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}
dependencyResolutionManagement {
    repositories {
        google()
        mavenCentral()
    }
}
rootProject.name = "delivery-agent"
include(":app")
