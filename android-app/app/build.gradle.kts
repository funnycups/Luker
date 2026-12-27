import com.android.build.api.variant.VariantOutputConfiguration

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

val projectRootDir = rootProject.projectDir.parentFile
val generatedNodeProjectDir = layout.buildDirectory.dir("generated/nodejs-project")
val stagingNodeProjectDir = layout.buildDirectory.dir("intermediates/mobile-runtime-staging")
val jniLibsDir = file("src/main/jniLibs")
val availableNodeAbis = jniLibsDir
    .listFiles()
    ?.filter { it.isDirectory && File(it, "libnode.so").isFile }
    ?.map { it.name }
    ?.toSet()
    ?: emptySet()
val targetNodeAbis = if (availableNodeAbis.isNotEmpty()) {
    availableNodeAbis.sorted()
} else {
    // Safe default for most real devices when libnode ABI set has not been prepared yet.
    listOf("arm64-v8a")
}
val packageJsonFile = File(projectRootDir, "package.json")

val requestedTasks = gradle.startParameter.taskNames
val requestedNonOptionTasks = requestedTasks
    .filterNot { it.startsWith("-") }
    .filterNot { it.substringAfterLast(':').equals("clean", ignoreCase = true) }
val liteOnlyOverride = (findProperty("lukerBuildLiteOnly") as? String)?.equals("true", ignoreCase = true) == true
val isLiteOnlyBuild = liteOnlyOverride || (
    requestedNonOptionTasks.isNotEmpty() &&
    requestedNonOptionTasks.all { it.contains("Lite", ignoreCase = true) }
)

fun parseAppVersionName(packageJson: File): String {
    val versionMatch = Regex("\"version\"\\s*:\\s*\"([^\"]+)\"").find(packageJson.readText())
        ?: error("Unable to read version from ${packageJson.path}")
    return versionMatch.groupValues[1]
}

fun parseAppVersionCode(versionName: String): Int {
    val semverMatch = Regex("^(\\d+)\\.(\\d+)\\.(\\d+)").find(versionName)
        ?: error("Version '$versionName' is not in semver format (major.minor.patch)")
    val (major, minor, patch) = semverMatch.destructured
    return major.toInt() * 1_000_000 + minor.toInt() * 1_000 + patch.toInt()
}

val appVersionName = parseAppVersionName(packageJsonFile)
val appVersionCode = parseAppVersionCode(appVersionName)

// Pre-compile frontend bundles at build time so the APK ships them as static
// assets and skips in-process compilation on first launch.
val prebuildFrontendBundles by tasks.registering(Exec::class) {
    workingDir = projectRootDir
    commandLine("node", "docker/build-lib.js")
    val outputDir = File(projectRootDir, "dist/_webpack")
    inputs.file(File(projectRootDir, "webpack.config.js"))
    inputs.file(File(projectRootDir, "docker/build-lib.js"))
    inputs.dir(File(projectRootDir, "src/frontend-bundles"))
    inputs.files(fileTree(File(projectRootDir, "public")) {
        exclude("scripts/extensions/third-party/**")
        exclude("css/user.css")
    })
    inputs.file(File(projectRootDir, "package.json"))
    inputs.file(File(projectRootDir, "package-lock.json"))
    outputs.dir(outputDir)
    outputs.dir(File(projectRootDir, "dist/_prebuilt-bundles"))
    outputs.cacheIf { true }
}

val prepareNodeProject by tasks.registering(Exec::class) {
    dependsOn(prebuildFrontendBundles)
    workingDir = projectRootDir
    val outAssetsDir = generatedNodeProjectDir.get().asFile
    val outStagingDir = stagingNodeProjectDir.get().asFile
    val tarFile = File(outAssetsDir, "runtime-bundle.tar")
    val tarSizeFile = File(outAssetsDir, "runtime-bundle-size.txt")
    val versionFile = File(outAssetsDir, "runtime-tree-version.txt")
    val bootstrapFile = file("src/full/assets/nodejs-project/bootstrap.js")

    doFirst {
        outAssetsDir.deleteRecursively()
        outAssetsDir.mkdirs()
    }

    commandLine(
        "node",
        File(projectRootDir, "scripts/stage-mobile-runtime.mjs").absolutePath,
        "--repo-root",
        projectRootDir.absolutePath,
        "--output-dir",
        outStagingDir.absolutePath,
        "--target",
        "android",
        "--bootstrap",
        bootstrapFile.absolutePath,
        "--tar",
        tarFile.absolutePath,
        "--tar-size-file",
        tarSizeFile.absolutePath,
        "--version-file",
        versionFile.absolutePath,
    )

    inputs.file(File(projectRootDir, "scripts/stage-mobile-runtime.mjs"))
    inputs.file(File(projectRootDir, "scripts/bundle-mobile-server.mjs"))
    inputs.file(File(projectRootDir, "scripts/build-meta.mjs"))
    inputs.file(File(projectRootDir, "server.js"))
    inputs.file(File(projectRootDir, "webpack.config.js"))
    inputs.file(File(projectRootDir, "package.json"))
    inputs.file(File(projectRootDir, "package-lock.json"))
    inputs.file(File(projectRootDir, "plugins.js"))
    inputs.file(File(projectRootDir, "plugins/package.json"))
    inputs.file(bootstrapFile)
    inputs.dir(File(projectRootDir, "default"))
    inputs.files(fileTree(File(projectRootDir, "docs")) {
        include("**/*.md")
    })
    inputs.dir(File(projectRootDir, "src"))
    inputs.dir(File(projectRootDir, "src/frontend-bundles"))
    inputs.files(fileTree(File(projectRootDir, "public")) {
        exclude("scripts/extensions/third-party/**")
        exclude("css/user.css")
    })
    inputs.dir(File(projectRootDir, "dist/_webpack"))
    inputs.dir(File(projectRootDir, "dist/_prebuilt-bundles"))
    outputs.file(tarFile)
    outputs.file(tarSizeFile)
    outputs.file(versionFile)
}

android {
    namespace = "com.luker.app"
    compileSdk = 34

    ndkVersion = "29.0.14206865"

    buildFeatures {
        buildConfig = true
    }

    defaultConfig {
        applicationId = "com.luker.app"
        minSdk = 26
        targetSdk = 34
        versionCode = appVersionCode
        versionName = appVersionName

        if (!isLiteOnlyBuild) {
            externalNativeBuild {
                cmake {
                    arguments += listOf("-DANDROID_STL=c++_shared")
                }
            }
        }
    }

    flavorDimensions += "edition"
    productFlavors {
        create("full") {
            dimension = "edition"
            isDefault = true
            buildConfigField("boolean", "IS_LITE", "false")
        }
        create("lite") {
            dimension = "edition"
            applicationIdSuffix = ".lite"
            buildConfigField("boolean", "IS_LITE", "true")
            if (!isLiteOnlyBuild) {
                externalNativeBuild {
                    cmake {
                        arguments += listOf("-DLUKER_LITE_BUILD=ON")
                    }
                }
            }
        }
    }

    splits {
        abi {
            isEnable = !isLiteOnlyBuild
            if (!isLiteOnlyBuild) {
                reset()
                include(*targetNodeAbis.toTypedArray())
                isUniversalApk = true
            }
        }
    }

    val releaseStoreFile = System.getenv("ANDROID_KEYSTORE_FILE")
    val releaseStorePassword = System.getenv("ANDROID_KEYSTORE_PASSWORD")
    val releaseKeyAlias = System.getenv("ANDROID_KEY_ALIAS")
    val releaseKeyPassword = System.getenv("ANDROID_KEY_PASSWORD")
    val hasReleaseSigning = listOf(
        releaseStoreFile,
        releaseStorePassword,
        releaseKeyAlias,
        releaseKeyPassword,
    ).all { !it.isNullOrBlank() }

    signingConfigs {
        if (hasReleaseSigning) {
            create("release") {
                storeFile = file(releaseStoreFile!!)
                storePassword = releaseStorePassword
                keyAlias = releaseKeyAlias
                keyPassword = releaseKeyPassword
            }
        }
    }

    buildTypes {
        debug {
            isMinifyEnabled = false
            isDebuggable = true
            // Share the release signature when CI provides it so a debug APK
            // is install-as-upgrade compatible with a previously installed
            // release APK. Falls back to AGP's default debug.keystore locally.
            if (hasReleaseSigning) {
                signingConfig = signingConfigs.getByName("release")
            }
        }
        release {
            isMinifyEnabled = false
            isShrinkResources = false
            if (hasReleaseSigning) {
                signingConfig = signingConfigs.getByName("release")
            } else {
                signingConfig = signingConfigs.getByName("debug")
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

    testOptions {
        unitTests {
            isIncludeAndroidResources = true
            isReturnDefaultValues = true
        }
    }

    sourceSets {
        getByName("main") {
            jniLibs.setSrcDirs(emptyList<Any>())
        }
        getByName("full") {
            assets.srcDir(generatedNodeProjectDir)
            jniLibs.srcDir("src/main/jniLibs")
        }
    }

    if (!isLiteOnlyBuild) {
        externalNativeBuild {
            cmake {
                path = file("src/main/cpp/CMakeLists.txt")
            }
        }
    }

    androidResources {
        // AAPT's default ignore pattern contains "<dir>_*", which silently drops
        // underscore-prefixed directories from APK assets. Node packages keep
        // runtime modules in such directories, so requiring them fails on device.
        ignoreAssetsPattern = "!.svn:!.git:!.ds_store:!*.scc:.*:!CVS:!thumbs.db:!picasa.ini:!*~"
    }

    packaging {
        resources {
            excludes += "/META-INF/{AL2.0,LGPL2.1}"
        }
    }
}

androidComponents {
    onVariants(selector().withFlavor("edition" to "lite")) { variant ->
        variant.packaging.jniLibs.excludes.add("**/*.so")
        variant.outputs.forEach { output ->
            if (output.outputType == VariantOutputConfiguration.OutputType.ONE_OF_MANY) {
                output.enabled.set(false)
            }
        }
    }
}

tasks.configureEach {
    val taskName = name
    val isUnitTestOnlyRun = requestedNonOptionTasks.isNotEmpty() &&
        requestedNonOptionTasks.all {
            it.contains("UnitTest", ignoreCase = true) ||
            it.substringAfterLast(':').equals("test", ignoreCase = true)
        }
    val requiresPreparedNodeProject =
        !isLiteOnlyBuild &&
        !isUnitTestOnlyRun &&
        taskName.contains("Full", ignoreCase = true) && (
            (taskName.startsWith("merge") && taskName.endsWith("Assets") && !taskName.contains("UnitTest")) ||
            taskName.startsWith("lintVitalAnalyze") ||
            taskName.endsWith("LintVitalReportModel")
        )
    if (requiresPreparedNodeProject) {
        dependsOn(prepareNodeProject)
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("com.google.android.material:material:1.12.0")
    implementation("androidx.webkit:webkit:1.11.0")
    testImplementation("junit:junit:4.13.2")
    testImplementation("org.robolectric:robolectric:4.11.1")
    testImplementation("androidx.test:core:1.6.1")
    testImplementation("androidx.test.ext:junit:1.2.1")
}
