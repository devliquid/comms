import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// The version comes from the Rust program, so every platform ships the same number.
val cargoVersion: String = rootProject.file("../Cargo.toml").readLines()
    .first { it.startsWith("version = ") }.substringAfter('"').substringBefore('"')
val (vMajor, vMinor, vPatch) = cargoVersion.split('.').map { it.toInt() }

android {
    namespace = "com.devliquid.comms"
    compileSdk = 36

    defaultConfig {
        applicationId = "com.devliquid.comms"
        minSdk = 26
        targetSdk = 35
        versionCode = vMajor * 10000 + vMinor * 100 + vPatch
        versionName = cargoVersion
    }

    val keystoreProps = Properties().apply {
        val f = rootProject.file("keystore.properties")
        if (f.exists()) f.inputStream().use { load(it) }
    }
    signingConfigs {
        create("release") {
            if (keystoreProps.isNotEmpty()) {
                storeFile = file(keystoreProps.getProperty("storeFile"))
                storePassword = keystoreProps.getProperty("storePassword")
                keyAlias = keystoreProps.getProperty("keyAlias")
                keyPassword = keystoreProps.getProperty("keyPassword")
            }
        }
    }
    buildTypes {
        release {
            signingConfig = signingConfigs.getByName("release")
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    buildFeatures { buildConfig = true }
    // The client (../ui) is copied in at build time, so the phone runs the same pages as the desktop.
    sourceSets["main"].assets.srcDir(layout.buildDirectory.dir("generated/ui-assets"))
}

val copyUi by tasks.registering(Copy::class) {
    from(rootProject.file("../ui"))
    // Settings > About shows these; on a computer the host serves them, on the phone they come with the app
    from(rootProject.file("../LICENSE.txt")) { rename { "license.txt" } }
    from(rootProject.file("../THIRD-PARTY-NOTICES.txt")) { rename { "notices.txt" } }
    into(layout.buildDirectory.dir("generated/ui-assets"))
}
tasks.named("preBuild") { dependsOn(copyUi) }

kotlin { compilerOptions { jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17) } }

dependencies {
    implementation("androidx.core:core-ktx:1.16.0")
    implementation("androidx.activity:activity-ktx:1.10.1")
    implementation("androidx.webkit:webkit:1.14.0")
    implementation("androidx.lifecycle:lifecycle-runtime-ktx:2.9.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.10.2")
}
