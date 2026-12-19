plugins {
    id("fabric-loom") version "1.9.2"
}

val modId = "om_pack_updater"
val modVersion = "1.0.0"
val mcVersion = "1.21.4"
val fabricLoaderVersion = "0.20.1"
val fabricApiVersion = "0.119.4+1.21.4"
val modmenuVersion = "13.0.4"

version = "$modVersion+$mcVersion"
group = "dev.omachine"

base {
    archivesName.set("om-pack-updater")
}

repositories {
    maven("https://maven.terraformersmc.com/releases/") { name = "TerraformersMC" }
    mavenCentral()
}

dependencies {
    minecraft("com.mojang:minecraft:$mcVersion")
    mappings(loom.officialMojangMappings())

    modImplementation("net.fabricmc:fabric-loader:$fabricLoaderVersion")
    modImplementation("net.fabricmc.fabric-api:fabric-api:$fabricApiVersion")

    // Optional ModMenu config hook: compile-only so ModMenu is never required at runtime.
    modCompileOnly("com.terraformersmc:modmenu:$modmenuVersion")

    testImplementation("org.junit.jupiter:junit-jupiter:5.11.4")
    testRuntimeOnly("org.junit.platform:junit-platform-launcher")
}

java {
    toolchain {
        languageVersion.set(JavaLanguageVersion.of(21))
    }
}

tasks.withType<JavaCompile>().configureEach {
    options.encoding = "UTF-8"
    options.release.set(21)
    options.compilerArgs.addAll(listOf("-Xlint:deprecation", "-Xlint:unchecked"))
}

tasks.processResources {
    val props = mapOf(
        "version" to version.toString(),
        "mod_id" to modId,
    )
    inputs.properties(props)
    filesMatching("fabric.mod.json") {
        expand(props)
    }
}

tasks.test {
    useJUnitPlatform()
    testLogging {
        events("passed", "skipped", "failed")
    }
}
