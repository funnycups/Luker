#include <jni.h>
#include <android/log.h>
#include <atomic>
#include <exception>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

#include "luker_native.h"
#include "node.h"

extern "C" {
void ares_library_init_jvm(JavaVM *jvm);
int ares_library_init_android(jobject connectivity_manager);
int ares_library_android_initialized(void);
}

static std::atomic<bool> g_node_running(false);
static std::mutex g_ares_mutex;
static constexpr const char* LOG_TAG = "LukerNative";
static constexpr int kAresSuccess = 0;

extern "C"
JNIEXPORT jint JNICALL
JNI_OnLoad(JavaVM *vm, void * /* reserved */) {
    ares_library_init_jvm(vm);
    return JNI_VERSION_1_6;
}

extern "C"
JNIEXPORT jint JNICALL
Java_com_luker_app_LukerRuntimeManager_initNativeDns(JNIEnv *env, jobject /* this */, jobject connectivity_manager) {
    if (connectivity_manager == nullptr) {
        __android_log_print(ANDROID_LOG_WARN, LOG_TAG, "Skipping c-ares Android DNS init: ConnectivityManager is null.");
        return -1;
    }
    std::lock_guard<std::mutex> lock(g_ares_mutex);
    if (ares_library_android_initialized() == kAresSuccess) {
        return kAresSuccess;
    }
    if (g_node_running.load()) {
        __android_log_print(ANDROID_LOG_WARN, LOG_TAG, "Skipping c-ares Android DNS init after Node runtime started.");
        return -1;
    }
    int rc = ares_library_init_android(connectivity_manager);
    if (env->ExceptionCheck()) {
        env->ExceptionDescribe();
        env->ExceptionClear();
        rc = -1;
    }
    __android_log_print(
        rc == kAresSuccess ? ANDROID_LOG_INFO : ANDROID_LOG_WARN,
        LOG_TAG,
        "ares_library_init_android rc=%d initialized=%s",
        rc,
        ares_library_android_initialized() == kAresSuccess ? "true" : "false"
    );
    return rc;
}

extern "C"
JNIEXPORT jint JNICALL
Java_com_luker_app_LukerRuntimeManager_startNodeWithArguments(JNIEnv *env, jobject /* this */, jobjectArray arguments) {
    if (arguments == nullptr) {
        __android_log_print(ANDROID_LOG_ERROR, LOG_TAG, "Refusing to start Node runtime: arguments array is null.");
        return -1;
    }
    if (g_node_running.exchange(true)) {
        __android_log_print(ANDROID_LOG_INFO, LOG_TAG, "Node runtime already running, skip duplicate start.");
        return 0;
    }

    int argc = env->GetArrayLength(arguments);
    if (argc < 0 || env->ExceptionCheck()) {
        if (env->ExceptionCheck()) {
            env->ExceptionDescribe();
            env->ExceptionClear();
        }
        g_node_running.store(false);
        return -1;
    }
    std::vector<std::string> args(argc);

    for (int i = 0; i < argc; i++) {
        jstring arg = (jstring) env->GetObjectArrayElement(arguments, i);
        if (arg == nullptr || env->ExceptionCheck()) {
            if (env->ExceptionCheck()) {
                env->ExceptionDescribe();
                env->ExceptionClear();
            }
            if (arg != nullptr) {
                env->DeleteLocalRef(arg);
            }
            __android_log_print(ANDROID_LOG_ERROR, LOG_TAG, "Refusing to start Node runtime: argument[%d] is null or invalid.", i);
            g_node_running.store(false);
            return -1;
        }
        const char *arg_str = env->GetStringUTFChars(arg, nullptr);
        if (arg_str == nullptr || env->ExceptionCheck()) {
            if (env->ExceptionCheck()) {
                env->ExceptionDescribe();
                env->ExceptionClear();
            }
            env->DeleteLocalRef(arg);
            __android_log_print(ANDROID_LOG_ERROR, LOG_TAG, "Refusing to start Node runtime: GetStringUTFChars failed for argument[%d].", i);
            g_node_running.store(false);
            return -1;
        }
        args[i] = arg_str;
        env->ReleaseStringUTFChars(arg, arg_str);
        env->DeleteLocalRef(arg);
    }

    try {
        __android_log_print(ANDROID_LOG_INFO, LOG_TAG, "Starting Node runtime with argc=%d, script=%s", argc, argc > 1 ? args[1].c_str() : "<none>");
        std::thread([args = std::move(args)]() mutable {
            std::vector<char *> argv(args.size());
            for (size_t i = 0; i < args.size(); i++) {
                argv[i] = const_cast<char *>(args[i].c_str());
            }
            __android_log_print(ANDROID_LOG_INFO, LOG_TAG, "Node thread entered.");
            luker_native_register_linked();
            __android_log_print(ANDROID_LOG_INFO, LOG_TAG, "Registered linked native binding %s v%s (abi=%d).",
                                LUKER_NATIVE_BINDING_NAME, luker_native_version(), luker_native_abi_version());
            int rc = node::Start(static_cast<int>(argv.size()), argv.data());
            __android_log_print(ANDROID_LOG_WARN, LOG_TAG, "Node runtime exited with code=%d", rc);
            g_node_running.store(false);
        }).detach();
    } catch (const std::exception& e) {
        __android_log_print(ANDROID_LOG_ERROR, LOG_TAG, "Failed to create Node thread: %s", e.what());
        g_node_running.store(false);
        return -1;
    } catch (...) {
        __android_log_print(ANDROID_LOG_ERROR, LOG_TAG, "Failed to create Node thread: unknown error");
        g_node_running.store(false);
        return -1;
    }

    return 0;
}

extern "C"
JNIEXPORT jboolean JNICALL
Java_com_luker_app_LukerRuntimeManager_isNodeProcessRunning(JNIEnv* /* env */, jobject /* this */) {
    return g_node_running.load() ? JNI_TRUE : JNI_FALSE;
}
