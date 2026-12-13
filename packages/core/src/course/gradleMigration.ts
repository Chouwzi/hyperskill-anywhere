import type { RawEduFile } from '../api/types';
import { isTermuxEnvironment } from '../auth';

const FORBIDDEN_GRADLE_SYMBOLS = /[ /\\:<>"?*|()]/g;
const LEADING_OR_TRAILING_DOTS = /(^[.]+)|([.]+$)/g;

/**
 * Exact implementation of GeneratorUtils.gradleSanitizeName (SPEC_API_AND_RUNNERS Section 5.3.1).
 */
export function gradleSanitizeName(name: string): string {
  return name.replace(FORBIDDEN_GRADLE_SYMBOLS, '_').replace(LEADING_OR_TRAILING_DOTS, '');
}

/**
 * Exact implementation of RunGradleUtilsKt.getGradleProjectName(task).
 * For Hyperskill FrameworkLesson stages, taskDirName is always "task".
 */
export function getGradleModuleName(
  lessonName: string,
  taskDirName = 'task',
  sectionName?: string,
): string {
  if (sectionName) {
    return `:${gradleSanitizeName(sectionName)}-${gradleSanitizeName(lessonName)}-${gradleSanitizeName(taskDirName)}`;
  }
  return `:${gradleSanitizeName(lessonName)}-${gradleSanitizeName(taskDirName)}`;
}

const LEGACY_UTIL_SOURCESET_RE =
  /(?<![\w.])project\((['"]):util\1\)\.sourceSets\.(?:main|test)\.output/g;

/**
 * GradleScriptMigration Rule 1:
 * Rewrite legacy `project(':util').sourceSets.main.output` -> `rootProject.project(':util').sourceSets.main.output`.
 */
export function migrateBuildGradle(content: string): string {
  return content.replace(LEGACY_UTIL_SOURCESET_RE, 'rootProject.$&');
}

const FOOJAY_PLUGIN_ID = 'org.gradle.toolchains.foojay-resolver-convention';
const FOOJAY_PLUGINS_BLOCK = `\n\nplugins {\n    id '${FOOJAY_PLUGIN_ID}' version '1.0.0'\n}`;

/**
 * GradleScriptMigration Rule 2 (with Termux Bionic libc guard):
 * Injects Foojay toolchain resolver after the first `buildscript { ... }` block on desktop OSes.
 * On Android Termux, skips injecting Foojay auto-download to prevent Gradle from downloading
 * glibc Linux JVMs that cannot execute under Bionic libc.
 */
export function migrateSettingsGradle(
  content: string,
  options: { isTermux?: boolean } = {},
): string {
  const isTermux = options.isTermux ?? isTermuxEnvironment();
  if (isTermux) {
    return content;
  }
  if (!content.includes('hs-gradle-plugin') || content.includes(FOOJAY_PLUGIN_ID)) {
    return content;
  }

  const match = /^\s*buildscript\s*\{/m.exec(content);
  if (!match || match.index === undefined) {
    return content;
  }

  // Brace-match `{` / `}` starting at the opening brace of buildscript {
  const openBraceIdx = content.indexOf('{', match.index);
  if (openBraceIdx < 0) return content;

  let depth = 0;
  let closeIdx = -1;
  for (let i = openBraceIdx; i < content.length; i++) {
    const ch = content[i];
    if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) {
        closeIdx = i;
        break;
      }
    }
  }

  if (closeIdx < 0) return content;

  return content.slice(0, closeIdx + 1) + FOOJAY_PLUGINS_BLOCK + content.slice(closeIdx + 1);
}

export function migrateGradleAdditionalFiles(
  files: RawEduFile[],
  options: { isTermux?: boolean } = {},
): RawEduFile[] {
  const isTermux = options.isTermux ?? isTermuxEnvironment();
  let hasGradleProperties = false;

  const migrated = files.map((file) => {
    const norm = file.name.replace(/\\/g, '/');
    if (norm === 'build.gradle') {
      return { ...file, text: migrateBuildGradle(file.text) };
    }
    if (norm === 'settings.gradle') {
      return { ...file, text: migrateSettingsGradle(file.text, { isTermux }) };
    }
    if (norm === 'gradle.properties') {
      hasGradleProperties = true;
      if (isTermux && !file.text.includes('org.gradle.java.installations.auto-download')) {
        return {
          ...file,
          text: `${file.text.trimEnd()}\norg.gradle.java.installations.auto-download=false\n`,
        };
      }
    }
    return file;
  });

  if (isTermux && !hasGradleProperties && migrated.some((f) => f.name.endsWith('build.gradle'))) {
    migrated.push({
      name: 'gradle.properties',
      is_visible: false,
      text: 'org.gradle.java.installations.auto-download=false\n',
    });
  }

  return migrated;
}

export function createDefaultHyperskillSettingsGradle(projectTitle: string): string {
  return `static String sanitizeName(String name) {
    return name.replaceAll("[ /\\\\\\\\:<>\\"?*|()]", "_").replaceAll("(^[.]+)|([.]+$)", "")
}

rootProject.name = '${gradleSanitizeName(projectTitle)}'

rootProject.projectDir.eachDirRecurse {
    if (!isTaskDir(it) || it.path.contains(".idea")) {
        return
    }
    def taskRelativePath = rootDir.toPath().relativize(it.toPath())
    def parts = []
    for (name in taskRelativePath) {
        parts.add(sanitizeName(name.toString()))
    }
    def moduleName = parts.join("-")
    include "$moduleName"
    project(":$moduleName").projectDir = it
}

def isTaskDir(File dir) {
    return new File(dir, "src").exists() || new File(dir, "test").exists()
}

include 'util'
`;
}

export function createDefaultHyperskillJavaBuildGradle(): string {
  return `buildscript {
    repositories {
        mavenCentral()
        maven { url 'https://packages.jetbrains.team/maven/p/hyperskill-hs-test/maven' }
        maven { url 'https://jitpack.io' }
    }
    dependencies {
        classpath 'com.github.hyperskill:hs-gradle-plugin:release-SNAPSHOT'
    }
}

configure(subprojects.findAll { it.name != 'util' }) {
    apply plugin: 'java'
    apply plugin: 'hyperskill'

    repositories {
        mavenCentral()
        maven { url 'https://packages.jetbrains.team/maven/p/hyperskill-hs-test/maven' }
        maven { url 'https://jitpack.io' }
    }

    dependencies {
        testImplementation 'com.github.hyperskill:hs-test:release-SNAPSHOT'
        testImplementation rootProject.project(':util').sourceSets.main.output
    }

    sourceSets {
        main.java.srcDir 'src'
        test.java.srcDir 'test'
    }

    test {
        outputs.upToDateWhen { false }
        systemProperty "file.encoding", "utf-8"
    }
}

project(':util') {
    apply plugin: 'java'
    repositories {
        mavenCentral()
        maven { url 'https://packages.jetbrains.team/maven/p/hyperskill-hs-test/maven' }
        maven { url 'https://jitpack.io' }
    }
    dependencies {
        implementation 'com.github.hyperskill:hs-test:release-SNAPSHOT'
    }
    sourceSets {
        main.java.srcDir 'src'
    }
}
`;
}
