plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

val ksPath: String? = System.getenv("RETUNE_KEYSTORE_PATH")
val ksPassword: String? = System.getenv("RETUNE_KEYSTORE_PASSWORD")
val keyAliasVal: String? = System.getenv("RETUNE_KEY_ALIAS")
val keyPasswordVal: String? = System.getenv("RETUNE_KEY_PASSWORD")
val hasReleaseSigning = !ksPath.isNullOrBlank() &&
    file(ksPath).exists() &&
    !ksPassword.isNullOrBlank() &&
    !keyAliasVal.isNullOrBlank() &&
    !keyPasswordVal.isNullOrBlank()

android {
    namespace = "io.openretune.app"
    compileSdk = 35

    defaultConfig {
        applicationId = "io.openretune.app"
        minSdk = 29
        targetSdk = 35
        versionCode = 3
        versionName = "1.2.0"
    }

    if (hasReleaseSigning) {
        signingConfigs {
            create("release") {
                storeFile = file(ksPath!!)
                storePassword = ksPassword
                keyAlias = keyAliasVal
                keyPassword = keyPasswordVal
            }
        }
    }

    buildTypes {
        debug {
            isMinifyEnabled = false
        }
        release {
            isMinifyEnabled = false
            if (hasReleaseSigning) {
                signingConfig = signingConfigs.getByName("release")
            }
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }
}

dependencies {
    testImplementation("junit:junit:4.13.2")
}
