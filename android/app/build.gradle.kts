plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

val signingEnvironment = listOf(
    "BLUEEAR_KEYSTORE",
    "BLUEEAR_STORE_PASSWORD",
    "BLUEEAR_KEY_ALIAS",
    "BLUEEAR_KEY_PASSWORD"
).associateWith { providers.environmentVariable(it).orNull }

android {
    namespace = "app.blueear.companion"
    compileSdk = 35

    defaultConfig {
        applicationId = "app.blueear.companion"
        minSdk = 29
        targetSdk = 35
        versionCode = 4
        versionName = "0.1.3"
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    val releaseSigning = if (signingEnvironment.values.all { !it.isNullOrBlank() }) {
        signingConfigs.create("distribution") {
            storeFile = file(signingEnvironment.getValue("BLUEEAR_KEYSTORE")!!)
            storePassword = signingEnvironment.getValue("BLUEEAR_STORE_PASSWORD")
            keyAlias = signingEnvironment.getValue("BLUEEAR_KEY_ALIAS")
            keyPassword = signingEnvironment.getValue("BLUEEAR_KEY_PASSWORD")
        }
    } else {
        null
    }

    buildTypes {
        release {
            signingConfig = releaseSigning
        }
    }
}

kotlin {
    jvmToolchain(17)
}

dependencies {
    implementation("androidx.activity:activity-ktx:1.10.1")
    implementation("com.journeyapps:zxing-android-embedded:4.3.0")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
}
