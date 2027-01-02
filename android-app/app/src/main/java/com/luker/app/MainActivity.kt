package com.luker.app

import android.Manifest
import android.annotation.SuppressLint
import android.app.Dialog
import android.app.DownloadManager
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.ActivityNotFoundException
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.os.Looper
import android.os.Message
import android.os.Process
import android.os.SystemClock
import android.text.InputType
import android.text.TextUtils
import android.util.Base64
import android.util.Log
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.Window
import android.view.WindowManager
import android.webkit.JavascriptInterface
import android.webkit.CookieManager
import android.webkit.HttpAuthHandler
import android.webkit.ConsoleMessage
import android.webkit.MimeTypeMap
import android.webkit.PermissionRequest
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebChromeClient
import android.webkit.URLUtil
import android.webkit.ValueCallback
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AlertDialog
import androidx.activity.result.contract.ActivityResultContracts
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.core.view.ViewCompat
import androidx.lifecycle.Lifecycle
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import java.io.File
import java.io.BufferedInputStream
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.io.PrintWriter
import java.io.StringWriter
import java.net.HttpURLConnection
import java.net.URL
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference
import org.json.JSONArray
import org.json.JSONObject

class MainActivity : AppCompatActivity() {
    private val tag = "LukerMainActivity"
    private val runtimeReportFileName = "luker-runtime-last-error.txt"
    private val messageAlertNotificationChannelId = "luker_message_alerts_v1"
    private val messageProgressNotificationChannelId = "luker_message_progress_v1"
    private val messageNotificationBaseId = 20000
    private val messageProgressNotificationId = 12002
    private val streamDownloadNotificationId = 12003
    private val streamDownloadTerminalNotificationId = 12004
    private val broadFileChooserExtensions = setOf(
        "byaf",
        "charx",
        // Some OEM document pickers incorrectly treat exact JSON MIME filters as "open with".
        "json",
        "jsonl",
        "preset",
        "settings",
        "yaml",
        "yml",
    )
    private lateinit var contentRoot: View
    private lateinit var webView: WebView
    private lateinit var loadingOverlay: View
    private lateinit var loadingProgress: View
    private lateinit var loadingText: TextView
    private lateinit var configureEndpointButton: Button
    private lateinit var fullscreenContainer: FrameLayout
    private lateinit var dataLocationCoordinator: LukerDataLocationUiCoordinator
    private var endpointDialog: AlertDialog? = null
    private var endpointFailureDialog: AlertDialog? = null
    private var endpointFailureDialogUrl: String? = null
    private var endpointFailureDialogShown = false
    private var pendingEndpointFailureUrl: String? = null
    private var httpAuthDialog: AlertDialog? = null
    private var popupDialog: Dialog? = null
    private var popupWebView: WebView? = null
    private var popupUrlText: TextView? = null
    private var pendingPopupWebView: WebView? = null
    @Volatile
    private var runtimeFailureDialogShown: Boolean = false
    private var pendingFilePathCallback: ValueCallback<Array<Uri>>? = null
    private var pendingWebPermissionRequest: PermissionRequest? = null
    private var pendingWebPermissionResources: Array<String>? = null
    private var pendingSaveBytes: ByteArray? = null
    private var pendingSaveMimeType: String? = null
    private var pendingSaveFileName: String? = null
    @Volatile
    private var currentWebViewUrl: String? = null
    private val currentMainFrameOrigin = AtomicReference("")
    private val privilegedBridgeSecret = AtomicReference<String?>(null)
    private var removePublicBridgeScript: (() -> Unit)? = null
    private var removePrivilegedBridgeScript: (() -> Unit)? = null
    private val publicBridge = LukerAndroidPublicBridge()
    private val privilegedBridge = LukerAndroidPrivilegedBridge()
    private val legacyBridge = LukerAndroidLegacyBridge()
    @Volatile
    private var cachedUserAgent: String? = null
    private val streamSaveQueue = LukerStreamSaveQueue<StreamRequest>(
        canLaunchPicker = {
            !isFinishing && !isDestroyed && lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)
        },
        launchPicker = { req -> launchSafPickerFor(req) },
        onLaunchFailed = { req, error ->
            Log.e(tag, "Failed to launch file save intent for stream download", error)
            val reason = "${error.javaClass.simpleName}: ${error.message ?: "no message"}"
            showStreamDownloadFailure(req.fileName, reason)
        },
    )
    private var pendingApkDownloadId: Long? = null
    private var apkDownloadReceiverRegistered = false
    private var immersiveModeEnabled: Boolean = false
    private var immersiveModeSource: String = "user"
    private var immersiveModeEnabledBeforeCustomView: Boolean = false
    private var pendingBackCheck: Boolean = false
    private var lastBackPressForExitMillis: Long = 0L
    private val confirmExitWindowMillis: Long = 2000L
    private var fullscreenCustomView: View? = null
    private var fullscreenCustomViewCallback: WebChromeClient.CustomViewCallback? = null
    private var contentRootBasePaddingLeft: Int = 0
    private var contentRootBasePaddingTop: Int = 0
    private var contentRootBasePaddingRight: Int = 0
    private var contentRootBasePaddingBottom: Int = 0
    private var lastAppliedImeOverlapBottom: Int = -1
    private data class MessageProgressSnapshot(
        val title: String,
        val body: String,
    )

    @Volatile
    private var backgroundKeepAliveEnabled: Boolean = false
    @Volatile
    private var generationActive: Boolean = false
    @Volatile
    private var localGenerationServiceElevated: Boolean = false
    @Volatile
    private var activityForeground: Boolean = false
    @Volatile
    private var activityStopped: Boolean = false
    private var forcedWebViewVisibleActive: Boolean = false
    private var nextMessageNotificationId: Int = messageNotificationBaseId
    private val postedMessageNotificationIds = LinkedHashSet<Int>()
    private var activeMessageProgress: MessageProgressSnapshot? = null
    @Volatile
    private var pendingReloadAfterBackgroundRendererExit: Boolean = false
    private val memoryPressureListener: (JSONObject) -> Unit = { detail ->
        dispatchNativeHealthEvent(detail)
    }
    private val diagnosticsExportInFlight = AtomicBoolean(false)
    private val forceWebViewVisibleRunnable = Runnable {
        applyForcedWebViewVisible()
    }
    private val forceWebViewVisibleRetryRunnable = Runnable {
        applyForcedWebViewVisible()
    }
    private val bootstrapSequence = AtomicInteger(0)
    private val recentHttpAuthAttempts = mutableMapOf<Pair<String, String>, LukerHttpAuthStore.Credentials>()
    private val backPressedCallback = object : OnBackPressedCallback(true) {
        override fun handleOnBackPressed() {
            if (this@MainActivity::dataLocationCoordinator.isInitialized &&
                dataLocationCoordinator.isBlockingOverlayVisible()
            ) {
                finish()
                return
            }

            if (fullscreenCustomView != null) {
                lastBackPressForExitMillis = 0L
                hideCustomFullscreenView()
                return
            }

            if (immersiveModeEnabled && immersiveModeSource == "fullscreen_api") {
                lastBackPressForExitMillis = 0L
                applyImmersiveMode(false)
                syncWebImmersiveMode(false)
                return
            }

            if (this@MainActivity::webView.isInitialized && webView.canGoBack()) {
                lastBackPressForExitMillis = 0L
                webView.goBack()
                return
            }

            tryWebHandleBackOrConfirmExit()
        }
    }

    private val apkDownloadReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            if (intent?.action != DownloadManager.ACTION_DOWNLOAD_COMPLETE) {
                return
            }

            val finishedDownloadId = intent.getLongExtra(DownloadManager.EXTRA_DOWNLOAD_ID, -1L)
            val pendingId = pendingApkDownloadId ?: return
            if (finishedDownloadId <= 0L || pendingId != finishedDownloadId) {
                return
            }

            pendingApkDownloadId = null
            handleApkDownloadFinished(finishedDownloadId)
        }
    }

    private val fileChooserLauncher = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        val callback = pendingFilePathCallback ?: return@registerForActivityResult
        pendingFilePathCallback = null
        val chosenUris = if (result.resultCode == RESULT_OK) {
            val parsedUris = WebChromeClient.FileChooserParams.parseResult(result.resultCode, result.data)
            if (!parsedUris.isNullOrEmpty()) parsedUris else extractChosenFileUris(result.data)
        } else {
            null
        }
        persistChosenFilePermissions(result.data, chosenUris)
        callback.onReceiveValue(chosenUris)
    }
    private val webPermissionLauncher = registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { grants ->
        val request = pendingWebPermissionRequest
        val resources = pendingWebPermissionResources
        pendingWebPermissionRequest = null
        pendingWebPermissionResources = null
        if (request == null || resources == null) {
            return@registerForActivityResult
        }

        val allowed = resources.filter { resource ->
            when (resource) {
                PermissionRequest.RESOURCE_AUDIO_CAPTURE -> grants[Manifest.permission.RECORD_AUDIO] == true
                PermissionRequest.RESOURCE_VIDEO_CAPTURE -> grants[Manifest.permission.CAMERA] == true
                else -> false
            }
        }

        if (allowed.isEmpty()) {
            request.deny()
        } else {
            request.grant(allowed.toTypedArray())
        }
    }
    private val notificationPermissionLauncher = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (!granted) {
            Log.w(tag, "Notification permission denied. Foreground runtime notification may be hidden.")
            LukerEndpointStatusNotification.clear(applicationContext)
        } else {
            syncEndpointStatusNotification()
        }
    }
    private val saveFileLauncher = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        val bytes = pendingSaveBytes
        val mimeType = pendingSaveMimeType
        val fileName = pendingSaveFileName
        pendingSaveBytes = null
        pendingSaveMimeType = null
        pendingSaveFileName = null

        val targetUri = result.data?.data
        if (result.resultCode != RESULT_OK || targetUri == null || bytes == null) {
            return@registerForActivityResult
        }

        Thread {
            try {
                contentResolver.openOutputStream(targetUri, "w")?.use { output ->
                    output.write(bytes)
                    output.flush()
                } ?: throw IOException("Unable to open output stream: $targetUri")
                runOnUiThread {
                    val savedName = fileName ?: getString(R.string.download_saved_fallback_name)
                    Toast.makeText(this, getString(R.string.download_saved, savedName), Toast.LENGTH_SHORT).show()
                }
            } catch (t: Throwable) {
                Log.e(tag, "Failed to save downloaded file (mime=$mimeType): $targetUri", t)
                runOnUiThread {
                    Toast.makeText(this, getString(R.string.download_failed), Toast.LENGTH_SHORT).show()
                }
            }
        }.start()
    }
    private val saveFileStreamLauncher = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        val targetUri = result.data?.data
        val accepted = result.resultCode == RESULT_OK && targetUri != null
        val req = streamSaveQueue.onPickerResult(accepted)
        if (!accepted || req == null || targetUri == null) {
            return@registerForActivityResult
        }
        Thread { performStreamDownload(req, targetUri) }.start()
    }
    private val manageStoragePermissionLauncher = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) {
        if (this::dataLocationCoordinator.isInitialized) {
            dataLocationCoordinator.onStoragePermissionResult()
        }
    }
    private val legacyStoragePermissionLauncher = registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
        if (this::dataLocationCoordinator.isInitialized) {
            dataLocationCoordinator.onStoragePermissionResult()
        }
    }
    private val openDirectoryTreeLauncher = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        if (this::dataLocationCoordinator.isInitialized) {
            dataLocationCoordinator.onSafTreePickerResult(result.resultCode, result.data)
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)
        window.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE)
        applyImmersiveMode(false)
        onBackPressedDispatcher.addCallback(this, backPressedCallback)

        contentRoot = findViewById(android.R.id.content)
        webView = findViewById(R.id.lukerWebView)
        loadingOverlay = findViewById(R.id.loadingOverlay)
        loadingProgress = findViewById(R.id.loadingProgress)
        loadingText = findViewById(R.id.loadingText)
        configureEndpointButton = findViewById(R.id.configureEndpointButton)
        fullscreenContainer = findViewById(R.id.fullscreenContainer)
        configureEndpointButton.setOnClickListener { showEndpointDialog() }
        dataLocationCoordinator = LukerDataLocationUiCoordinator(
            activity = this,
            loadingOverlay = loadingOverlay,
            loadingProgress = loadingProgress,
            loadingText = loadingText,
            configureEndpointButton = configureEndpointButton,
            firstRunOverlay = findViewById(R.id.firstRunOverlay),
            firstRunPrivateCard = findViewById(R.id.firstRunPrivateCard),
            firstRunPrivateRadio = findViewById(R.id.firstRunPrivateRadio),
            firstRunCustomCard = findViewById(R.id.firstRunCustomCard),
            firstRunCustomRadio = findViewById(R.id.firstRunCustomRadio),
            firstRunCustomDetails = findViewById(R.id.firstRunCustomDetails),
            firstRunCustomPathText = findViewById(R.id.firstRunCustomPathText),
            firstRunChooseFolderButton = findViewById(R.id.firstRunChooseFolderButton),
            firstRunCustomStatusBanner = findViewById(R.id.firstRunCustomStatusBanner),
            firstRunStartButton = findViewById(R.id.firstRunStartButton),
            locationRecoveryOverlay = findViewById(R.id.locationRecoveryOverlay),
            recoveryTitleText = findViewById(R.id.recoveryTitleText),
            recoveryMessageText = findViewById(R.id.recoveryMessageText),
            recoveryDetailText = findViewById(R.id.recoveryDetailText),
            recoveryGrantPermissionButton = findViewById(R.id.recoveryGrantPermissionButton),
            recoveryRetryButton = findViewById(R.id.recoveryRetryButton),
            recoveryChooseAnotherButton = findViewById(R.id.recoveryChooseAnotherButton),
            recoveryKeepPreviousButton = findViewById(R.id.recoveryKeepPreviousButton),
            recoveryQuitButton = findViewById(R.id.recoveryQuitButton),
            launchManageStoragePermission = { intent -> manageStoragePermissionLauncher.launch(intent) },
            launchLegacyStoragePermissions = {
                legacyStoragePermissionLauncher.launch(
                    arrayOf(
                        Manifest.permission.READ_EXTERNAL_STORAGE,
                        Manifest.permission.WRITE_EXTERNAL_STORAGE,
                    ),
                )
            },
            launchSafTreePicker = { intent -> openDirectoryTreeLauncher.launch(intent) },
            isBootstrapCurrent = { token -> isBootstrapCurrent(token) },
            onRebootGate = { bootstrapConfiguredEndpoint() },
            onProceedToBoot = { activeDataRoot, token -> proceedToLocalBoot(activeDataRoot, token) },
            onDispatchBridgeResult = { restarting, canceled, error ->
                dispatchDataDirectoryResult(restarting, canceled, error)
            },
        )
        dataLocationCoordinator.restoreInstanceState(savedInstanceState)

        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = true
            allowContentAccess = true
            mediaPlaybackRequiresUserGesture = false
            setSupportMultipleWindows(true)
        }
        cachedUserAgent = runCatching { webView.settings.userAgentString }.getOrNull()
        contentRootBasePaddingLeft = contentRoot.paddingLeft
        contentRootBasePaddingTop = contentRoot.paddingTop
        contentRootBasePaddingRight = contentRoot.paddingRight
        contentRootBasePaddingBottom = contentRoot.paddingBottom
        installImeInsetsHandling()
        LukerCdpCapture.setOnTraceStateChanged { notifyDebugCapture("onCaptureStateChanged") }
        installJsBridges()
        webView.webChromeClient = object : WebChromeClient() {
            override fun onConsoleMessage(message: ConsoleMessage?): Boolean {
                logConsoleMessage(message)
                return super.onConsoleMessage(message)
            }

            override fun onCreateWindow(
                view: WebView?,
                isDialog: Boolean,
                isUserGesture: Boolean,
                resultMsg: Message?,
            ): Boolean {
                if (resultMsg == null || !isUserGesture) {
                    return false
                }
                val transport = resultMsg.obj as WebView.WebViewTransport
                if (isDialog) {
                    showPopupWindow { popup ->
                        transport.webView = popup
                        resultMsg.sendToTarget()
                    }
                    return true
                }

                // A new window request without window features does not carry
                // its URL into onCreateWindow. Hand the request to a webview
                // that is not shown yet and decide on its first navigation.
                pendingPopupWebView?.let { discardPopupWebView(it) }
                val pending = createPopupWebView(decideFirstNavigation = true)
                pendingPopupWebView = pending
                transport.webView = pending
                resultMsg.sendToTarget()
                return true
            }

            override fun onCloseWindow(window: WebView?) {
                dismissPopupWindow(window)
            }

            override fun onShowCustomView(view: View?, callback: CustomViewCallback?) {
                if (view == null) {
                    callback?.onCustomViewHidden()
                    return
                }
                showCustomFullscreenView(view, callback)
            }

            override fun onHideCustomView() {
                hideCustomFullscreenView()
            }

            override fun onShowFileChooser(
                webView: WebView?,
                filePathCallback: ValueCallback<Array<Uri>>?,
                fileChooserParams: FileChooserParams?,
            ): Boolean {
                if (filePathCallback == null) {
                    return false
                }
                pendingFilePathCallback?.onReceiveValue(null)
                pendingFilePathCallback = filePathCallback

                val chooserIntent = buildFileChooserIntent(fileChooserParams)

                return try {
                    fileChooserLauncher.launch(chooserIntent)
                    true
                } catch (e: ActivityNotFoundException) {
                    pendingFilePathCallback = null
                    Log.e(tag, "No activity can handle file chooser intent", e)
                    false
                }
            }

            override fun onPermissionRequest(request: PermissionRequest?) {
                if (request == null) {
                    return
                }
                val requestedResources = request.resources ?: emptyArray()
                if (requestedResources.isEmpty()) {
                    request.deny()
                    return
                }

                val allowedResources = LukerMediaPermissionPolicy.filterAllowedMediaResources(
                    requestOrigin = request.origin?.toString(),
                    activeEndpointOrigin = resolveAppOrigin(),
                    requestedResources = requestedResources,
                    topLevelUrl = webView.url ?: "",
                )
                if (allowedResources.isEmpty()) {
                    request.deny()
                    return
                }

                val requiredRuntimePermissions = allowedResources
                    .flatMap { resource ->
                        when (resource) {
                            PermissionRequest.RESOURCE_AUDIO_CAPTURE -> listOf(Manifest.permission.RECORD_AUDIO)
                            PermissionRequest.RESOURCE_VIDEO_CAPTURE -> listOf(Manifest.permission.CAMERA)
                            else -> emptyList()
                        }
                    }
                    .distinct()

                val allGranted = requiredRuntimePermissions.all { permission ->
                    ContextCompat.checkSelfPermission(this@MainActivity, permission) == PackageManager.PERMISSION_GRANTED
                }
                if (allGranted) {
                    request.grant(allowedResources.toTypedArray())
                    return
                }

                pendingWebPermissionRequest?.deny()
                pendingWebPermissionRequest = request
                pendingWebPermissionResources = allowedResources.toTypedArray()
                webPermissionLauncher.launch(requiredRuntimePermissions.toTypedArray())
            }

            override fun onPermissionRequestCanceled(request: PermissionRequest?) {
                if (pendingWebPermissionRequest == request) {
                    pendingWebPermissionRequest = null
                    pendingWebPermissionResources = null
                }
                super.onPermissionRequestCanceled(request)
            }
        }
        webView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                if (request == null || !request.isForMainFrame || request.isRedirect) {
                    return false
                }
                val url = request.url?.toString()
                if (LukerExternalLinkPolicy.routeTopLevelNavigation(
                        url,
                        view?.url,
                        resolveAppOrigin(),
                        LukerExternalLinkSettings.openExternally,
                    ) == LinkRoute.SYSTEM_BROWSER
                ) {
                    openInSystemBrowser(url)
                    return true
                }
                return false
            }

            override fun onReceivedHttpAuthRequest(
                view: WebView?,
                handler: HttpAuthHandler?,
                host: String?,
                realm: String?,
            ) {
                val safeView = view ?: run {
                    handler?.cancel()
                    return
                }
                val safeHandler = handler ?: return
                val authHost = host?.trim().orEmpty().ifBlank {
                    Uri.parse(safeView.url.orEmpty()).host.orEmpty()
                }
                val authRealm = realm?.trim().orEmpty()
                val authKey = buildHttpAuthKey(authHost, authRealm)
                val storedCredentials = LukerHttpAuthStore.load(applicationContext, authHost, authRealm)
                val lastAttemptedCredentials = recentHttpAuthAttempts[authKey]

                if (storedCredentials != null && storedCredentials != lastAttemptedCredentials) {
                    recentHttpAuthAttempts[authKey] = storedCredentials
                    safeHandler.proceed(storedCredentials.username, storedCredentials.password)
                    return
                }

                if (storedCredentials != null && storedCredentials == lastAttemptedCredentials) {
                    LukerHttpAuthStore.clear(applicationContext, authHost, authRealm)
                }

                runOnUiThread {
                    showHttpAuthDialog(
                        handler = safeHandler,
                        host = authHost,
                        realm = authRealm,
                        prefill = lastAttemptedCredentials ?: storedCredentials,
                    )
                }
            }

            override fun onPageStarted(view: WebView?, url: String?, favicon: Bitmap?) {
                val previousOrigin = LukerExternalLinkPolicy.originOf(currentWebViewUrl)
                val nextOrigin = LukerExternalLinkPolicy.originOf(url)
                if (previousOrigin.isNotEmpty() && previousOrigin != nextOrigin) {
                    closePopupWindow()
                    pendingPopupWebView?.let { discardPopupWebView(it) }
                }
                updateCurrentMainFrameUrl(url)
                resetActiveGenerationState()
                if (!LukerEndpointConfig.load(applicationContext).needsEndpointSetup) {
                    LukerCdpCollector.updateAllowedOrigin(resolveCurrentCaptureOrigin())
                }
                // A failure dialog belongs to the navigation that produced it.
                // A new URL dismisses it; the same URL is the failing navigation
                // itself, whose error callback arrives before this one.
                val failureUrl = endpointFailureDialogUrl
                if (failureUrl != null && url != failureUrl) {
                    endpointFailureDialog?.dismiss()
                }
                endpointFailureDialogShown = false
                // A navigation replaces the document being traced. Finalize off the
                // UI thread so the trace is flushed and sealed on disk without
                // blocking WebView callbacks.
                if (LukerCdpCapture.isTraceRecording()) {
                    startCaptureThread("luker-trace-finalize") {
                        val saved = LukerCdpCapture.finalizeTrace()
                        LukerDebugTrail.append(
                            "native",
                            "cdp-capture state=trace-nav-finalize file=${saved?.name ?: "<none>"}",
                        )
                        if (saved != null) {
                            enqueueLocalFileRequest(saved, saved.name, "application/json", deleteOnSuccess = false)
                            notifyDebugCapture("onCaptureReady", "trace")
                        } else {
                            notifyDebugCapture("onCaptureStateChanged")
                        }
                    }
                }
            }

            override fun onReceivedError(view: WebView?, request: WebResourceRequest?, error: WebResourceError?) {
                if (request == null || error == null) return
                if (LukerEndpointConfig.load(applicationContext).needsEndpointSetup) return
                if (LukerEndpointFailureClassifier.shouldShowForNetworkError(
                        error.errorCode,
                        error.description?.toString(),
                        request.isForMainFrame,
                    )
                ) {
                    maybeShowEndpointFailure(request.url?.toString())
                }
            }

            override fun onReceivedHttpError(
                view: WebView?,
                request: WebResourceRequest?,
                errorResponse: WebResourceResponse?,
            ) {
                if (request == null || errorResponse == null) return
                if (LukerEndpointConfig.load(applicationContext).needsEndpointSetup) return
                if (LukerEndpointFailureClassifier.shouldShowForHttpStatus(
                        errorResponse.statusCode,
                        request.isForMainFrame,
                    )
                ) {
                    maybeShowEndpointFailure(request.url?.toString())
                }
            }

            override fun doUpdateVisitedHistory(view: WebView?, url: String?, isReload: Boolean) {
                super.doUpdateVisitedHistory(view, url, isReload)
                updateCurrentMainFrameUrl(url)
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                updateCurrentMainFrameUrl(url)
                recentHttpAuthAttempts.clear()
                if (LukerEndpointConfig.load(applicationContext).needsEndpointSetup) {
                    view?.clearHistory()
                    return
                }
                LukerCdpCollector.updateAllowedOrigin(resolveCurrentCaptureOrigin())
                installBlobDownloadBridge()
                loadingOverlay.visibility = View.GONE
                window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            }

            override fun onRenderProcessGone(view: WebView?, detail: RenderProcessGoneDetail?): Boolean {
                val crashed = detail?.didCrash() ?: false
                val rendererPriority = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    detail?.rendererPriorityAtExit()
                } else {
                    null
                }
                val url = runCatching { view?.url }.getOrNull()
                val foregroundAtExit = activityForeground
                val memorySnapshot = LukerDiagnosticsExporter.collectMemorySnapshot(applicationContext)
                val memoryAtExit = memorySnapshot.toSummaryText()
                val compactMemoryAtExit = memorySnapshot.toCompactLine()
                val processMemoryJson = memorySnapshot.toProcessMemoryJson()
                val systemMemoryJson = memorySnapshot.toSystemMemoryJson()
                val cdpSeries = LukerCdpCollector.recentMetricsSeriesJson()
                val recoveryDecision = LukerNativeHealthStore.shared.recordRendererExit(
                    didCrash = crashed,
                    foreground = foregroundAtExit,
                    rendererPriorityAtExit = rendererPriority,
                    memorySummary = compactMemoryAtExit,
                    cdpSeriesJson = cdpSeries,
                    processMemory = processMemoryJson,
                    systemMemory = systemMemoryJson,
                )
                Log.w(tag, "WebView render process gone (didCrash=$crashed, priority=$rendererPriority, foreground=$foregroundAtExit, recovery=$recoveryDecision, url=$url)")
                updateCurrentMainFrameUrl(null)
                revokePrivilegedBridge()
                resetActiveGenerationState()
                runCatching {
                    (view?.parent as? ViewGroup)?.removeView(view)
                    view?.destroy()
                }
                LukerDebugTrail.append(
                    "native",
                    "renderProcessGone didCrash=$crashed priority=${rendererPriority ?: -1} foreground=$foregroundAtExit recovery=$recoveryDecision url=$url $compactMemoryAtExit",
                )
                startCaptureThread("luker-webview-crash") {
                    val savedTrace = LukerCdpCapture.finalizeTrace()
                    if (savedTrace != null) {
                        LukerDebugTrail.append("native", "cdp-capture state=trace-crash-finalize file=${savedTrace.name}")
                    }
                    val crash = LukerCrashCapture.captureWebViewCrash(
                        context = applicationContext,
                        webViewUrl = url,
                        didCrash = crashed,
                        rendererPriorityAtExit = rendererPriority,
                        foregroundAtExit = foregroundAtExit,
                        memorySnapshotAtExit = memoryAtExit,
                    )
                    val cdpSnapshot = LukerCdpCollector.harvestForCrash(applicationContext)
                    // Go through the shared enrichment helper instead of
                    // duplicating debug-trail + logcat + cdp-snapshot append
                    // logic here — the two paths were drifting.
                    val enriched = LukerCrashCapture.enrichCrashReport(
                        applicationContext,
                        crash,
                        cdpSnapshot?.absolutePath,
                    )
                    window.decorView.post {
                        if (isFinishing || isDestroyed) {
                            return@post
                        }
                        if (recoveryDecision == LukerNativeHealthStore.RecoveryDecision.AUTO_RELOAD) {
                            if (!foregroundAtExit && !crashed && !activityForeground) {
                                pendingReloadAfterBackgroundRendererExit = true
                                LukerDebugTrail.append("native", "renderProcessGone deferred-reload reason=background-reclaim")
                            } else {
                                pendingReloadAfterBackgroundRendererExit = false
                                recreate()
                            }
                        } else {
                            showWebViewCrashDialog(enriched.report, enriched.reportFile)
                        }
                    }
                }
                return true
            }
        }
        webView.setDownloadListener { url, userAgent, contentDisposition, mimeType, _ ->
            handleWebViewDownload(url, userAgent, contentDisposition, mimeType)
        }
        registerApkDownloadReceiver()
        ensureNotificationPermissionIfNeeded()

        val launchAction = intent?.action
        bootstrapConfiguredEndpoint()
        handleLaunchIntent(intent)
        maybePromptForCustomEndpointOnLaunch(savedInstanceState, launchAction)
        maybeShowPreviousCrashReport()
    }

    private fun maybeShowPreviousCrashReport() {
        val crash = LukerCrashCapture.pollUnhandledCrash(applicationContext) ?: return
        Log.w(tag, "Detected abnormal exit from previous session: ${crash.report.lineSequence().firstOrNull()}")
        window.decorView.post {
            if (isFinishing || isDestroyed) {
                return@post
            }
            val fullReportFile = resolveReportFile(crash.report, crash.reportFile)
            showReportDialog(
                titleRes = R.string.crash_report_dialog_title,
                introRes = R.string.crash_report_dialog_intro,
                shareSubjectRes = R.string.crash_report_share_subject,
                summary = buildCrashSummary(crash.report),
                fullReportFile = fullReportFile,
            )
        }
    }

    private fun buildFileChooserIntent(fileChooserParams: WebChromeClient.FileChooserParams?): Intent {
        val mimeSelection = resolveAcceptedMimeTypes(fileChooserParams)
        val chooserIntent = try {
            fileChooserParams?.createIntent()
        } catch (t: Throwable) {
            Log.w(tag, "Failed to create system file chooser intent", t)
            null
        } ?: buildFallbackFileChooserIntent()

        return normalizeFileChooserIntent(chooserIntent, fileChooserParams, mimeSelection)
    }

    private fun buildFallbackFileChooserIntent(): Intent {
        return Intent(Intent.ACTION_GET_CONTENT)
    }

    private fun normalizeFileChooserIntent(
        chooserIntent: Intent,
        fileChooserParams: WebChromeClient.FileChooserParams?,
        mimeSelection: MimeSelection,
    ): Intent {
        val targetIntent = extractFileChooserTargetIntent(chooserIntent) ?: chooserIntent
        targetIntent.addCategory(Intent.CATEGORY_OPENABLE)
        targetIntent.putExtra(
            Intent.EXTRA_ALLOW_MULTIPLE,
            fileChooserParams?.mode == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE,
        )
        targetIntent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)

        if (targetIntent.action == Intent.ACTION_OPEN_DOCUMENT) {
            targetIntent.addFlags(Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION)
        }

        when {
            mimeSelection.requiresBroadFilter || mimeSelection.mimeTypes.isEmpty() -> {
                // Non-standard extensions such as .jsonl are frequently exposed as generic files by Android providers.
                targetIntent.type = "*/*"
                targetIntent.removeExtra(Intent.EXTRA_MIME_TYPES)
            }
            mimeSelection.mimeTypes.size == 1 -> {
                targetIntent.type = mimeSelection.mimeTypes.first()
                targetIntent.removeExtra(Intent.EXTRA_MIME_TYPES)
            }
            else -> {
                targetIntent.type = "*/*"
                targetIntent.putExtra(Intent.EXTRA_MIME_TYPES, mimeSelection.mimeTypes.toTypedArray())
            }
        }

        chooserIntent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        if (targetIntent.action == Intent.ACTION_OPEN_DOCUMENT || chooserIntent.action == Intent.ACTION_OPEN_DOCUMENT) {
            chooserIntent.addFlags(Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION)
        }

        if (targetIntent !== chooserIntent) {
            chooserIntent.putExtra(Intent.EXTRA_INTENT, targetIntent)
        }

        return chooserIntent
    }

    @Suppress("DEPRECATION")
    private fun extractFileChooserTargetIntent(chooserIntent: Intent): Intent? {
        if (chooserIntent.action != Intent.ACTION_CHOOSER) {
            return chooserIntent
        }

        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            chooserIntent.getParcelableExtra(Intent.EXTRA_INTENT, Intent::class.java)
        } else {
            chooserIntent.getParcelableExtra(Intent.EXTRA_INTENT)
        }
    }

    private fun resolveAcceptedMimeTypes(fileChooserParams: WebChromeClient.FileChooserParams?): MimeSelection {
        val mimeTypes = linkedSetOf<String>()
        var requiresBroadFilter = false

        for (acceptType in tokenizeAcceptedFileTypes(fileChooserParams)) {
            val resolved = resolveAcceptTypeToMimeTypes(acceptType)
            if (resolved == null) {
                requiresBroadFilter = true
                continue
            }
            mimeTypes += resolved
        }

        return MimeSelection(
            mimeTypes = mimeTypes,
            requiresBroadFilter = requiresBroadFilter,
        )
    }

    private fun tokenizeAcceptedFileTypes(fileChooserParams: WebChromeClient.FileChooserParams?): List<String> {
        return fileChooserParams?.acceptTypes
            ?.asSequence()
            ?.flatMap { value -> value.split(',').asSequence() }
            ?.map { value -> value.trim() }
            ?.filter { value -> value.isNotEmpty() }
            ?.toList()
            .orEmpty()
    }

    private fun resolveAcceptTypeToMimeTypes(rawAcceptType: String): Set<String>? {
        val acceptType = rawAcceptType.trim().lowercase(Locale.ROOT)
        if (acceptType.isEmpty()) {
            return emptySet()
        }

        if (!acceptType.startsWith('.')) {
            return setOf(acceptType)
        }

        val extension = acceptType.removePrefix(".")
        if (extension in broadFileChooserExtensions) {
            return null
        }

        val mimeTypes = linkedSetOf<String>()
        MimeTypeMap.getSingleton().getMimeTypeFromExtension(extension)?.let(mimeTypes::add)
        when (extension) {
            "json" -> mimeTypes.add("application/json")
        }

        return mimeTypes.takeIf { it.isNotEmpty() }
    }

    private data class MimeSelection(
        val mimeTypes: Set<String>,
        val requiresBroadFilter: Boolean,
    )

    private fun persistChosenFilePermissions(resultData: Intent?, chosenUris: Array<Uri>?) {
        if (chosenUris.isNullOrEmpty()) {
            return
        }

        val resultFlags = resultData?.flags ?: 0
        val canPersist = (resultFlags and Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION) != 0
        val readFlags = resultFlags and Intent.FLAG_GRANT_READ_URI_PERMISSION
        if (!canPersist || readFlags == 0) {
            return
        }

        for (uri in chosenUris) {
            try {
                contentResolver.takePersistableUriPermission(uri, readFlags)
            } catch (error: SecurityException) {
                Log.d(tag, "Chosen URI does not support persistable permission: $uri", error)
            } catch (error: Throwable) {
                Log.w(tag, "Failed to persist chosen file permission: $uri", error)
            }
        }
    }

    private fun extractChosenFileUris(resultData: Intent?): Array<Uri>? {
        if (resultData == null) {
            return null
        }

        val uris = linkedSetOf<Uri>()
        resultData.data?.let(uris::add)
        resultData.dataString
            ?.takeIf { it.isNotBlank() }
            ?.let(Uri::parse)
            ?.let(uris::add)

        val clipData = resultData.clipData
        if (clipData != null) {
            for (index in 0 until clipData.itemCount) {
                clipData.getItemAt(index)?.uri?.let(uris::add)
            }
        }

        return uris.takeIf { it.isNotEmpty() }?.toTypedArray()
    }

    override fun onNewIntent(intent: Intent?) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleLaunchIntent(intent)
    }

    private fun ensureNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            return
        }
        val granted = ContextCompat.checkSelfPermission(
            this,
            Manifest.permission.POST_NOTIFICATIONS,
        ) == PackageManager.PERMISSION_GRANTED
        if (!granted) {
            notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
    }

    private fun ensureMessageNotificationChannels() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            return
        }
        val manager = getSystemService(NotificationManager::class.java)
        if (manager.getNotificationChannel(messageAlertNotificationChannelId) == null) {
            val alertChannel = NotificationChannel(
                messageAlertNotificationChannelId,
                getString(R.string.message_alert_channel_name),
                NotificationManager.IMPORTANCE_HIGH,
            ).apply {
                description = getString(R.string.message_alert_channel_description)
            }
            manager.createNotificationChannel(alertChannel)
        }
        if (manager.getNotificationChannel(messageProgressNotificationChannelId) == null) {
            val progressChannel = NotificationChannel(
                messageProgressNotificationChannelId,
                getString(R.string.message_progress_channel_name),
                NotificationManager.IMPORTANCE_LOW,
            ).apply {
                description = getString(R.string.message_progress_channel_description)
            }
            manager.createNotificationChannel(progressChannel)
        }
    }

    private fun showMessageCompletionNotification(rawTitle: String?, rawBody: String?) {
        clearMessageProgressNotificationInternal()

        if (activityForeground) {
            return
        }

        if (!hasPostNotificationsPermission()) {
            return
        }

        ensureMessageNotificationChannels()

        val title = rawTitle?.trim().orEmpty().ifBlank {
            getString(R.string.message_notification_default_title)
        }
        val body = rawBody?.trim().orEmpty().ifBlank {
            getString(R.string.message_notification_default_body)
        }

        val intent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val pendingIntent = PendingIntent.getActivity(
            this,
            0,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        val notificationId = nextMessageNotificationId
        nextMessageNotificationId = if (nextMessageNotificationId == Int.MAX_VALUE) {
            messageNotificationBaseId
        } else {
            nextMessageNotificationId + 1
        }

        val now = System.currentTimeMillis()
        val notification = NotificationCompat.Builder(this, messageAlertNotificationChannelId)
            .setSmallIcon(R.drawable.ic_notification_runtime)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setWhen(now)
            .setShowWhen(true)
            .setOnlyAlertOnce(false)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setDefaults(NotificationCompat.DEFAULT_ALL)
            .setAutoCancel(true)
            .setContentIntent(pendingIntent)
            .build()

        runCatching {
            val manager = NotificationManagerCompat.from(this)
            manager.cancel(notificationId)
            postedMessageNotificationIds.add(notificationId)
            manager.notify(notificationId, notification)
        }.onFailure {
            Log.w(tag, "Failed to post message completion notification", it)
        }
    }

    private fun showMessageProgressNotification(rawTitle: String?, rawBody: String?) {
        val title = rawTitle?.trim().orEmpty().ifBlank {
            getString(R.string.message_notification_default_title)
        }
        val body = rawBody?.trim().orEmpty().ifBlank {
            getString(R.string.message_notification_progress_body)
        }
        activeMessageProgress = MessageProgressSnapshot(title = title, body = body)
        if (!activityForeground) {
            postMessageProgressNotification(title, body)
        }
    }

    private fun postMessageProgressNotification(title: String, body: String) {
        if (!hasPostNotificationsPermission()) {
            return
        }

        ensureMessageNotificationChannels()

        val intent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val pendingIntent = PendingIntent.getActivity(
            this,
            0,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        val notification = NotificationCompat.Builder(this, messageProgressNotificationChannelId)
            .setSmallIcon(R.drawable.ic_notification_runtime)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setAutoCancel(false)
            .setContentIntent(pendingIntent)
            .build()

        runCatching {
            NotificationManagerCompat.from(this).notify(messageProgressNotificationId, notification)
        }.onFailure {
            Log.w(tag, "Failed to post message progress notification", it)
        }
    }

    private fun dismissDisplayedMessageProgressNotification() {
        runCatching {
            NotificationManagerCompat.from(this).cancel(messageProgressNotificationId)
        }.onFailure {
            Log.w(tag, "Failed to clear message progress notification", it)
        }
    }

    private fun syncMessageProgressNotificationForLifecycle() {
        if (activityForeground) {
            dismissDisplayedMessageProgressNotification()
            return
        }
        val snapshot = activeMessageProgress ?: return
        postMessageProgressNotification(snapshot.title, snapshot.body)
    }

    private fun clearMessageProgressNotificationInternal() {
        activeMessageProgress = null
        dismissDisplayedMessageProgressNotification()
    }

    private fun clearDeliveredMessageCompletionNotifications() {
        val compatManager = NotificationManagerCompat.from(this)
        if (postedMessageNotificationIds.isNotEmpty()) {
            val ids = postedMessageNotificationIds.toList()
            postedMessageNotificationIds.clear()
            for (id in ids) {
                runCatching { compatManager.cancel(id) }
            }
        }
        runCatching {
            val sysManager = getSystemService(NotificationManager::class.java)
            for (statusBarNotification in sysManager?.activeNotifications.orEmpty()) {
                if (statusBarNotification.notification?.channelId == messageAlertNotificationChannelId) {
                    compatManager.cancel(statusBarNotification.tag, statusBarNotification.id)
                }
            }
        }.onFailure {
            Log.w(tag, "Failed to clear delivered message completion notifications", it)
        }
    }

    private fun installJsBridges() {
        val registrar = documentStartScriptRegistrar
        if (registrar.isSupported()) {
            webView.addJavascriptInterface(publicBridge, LukerBridgePolicy.PUBLIC_BRIDGE_JS_NAME)
            webView.addJavascriptInterface(privilegedBridge, LukerBridgePolicy.PRIVILEGED_BRIDGE_JS_NAME)
            removePublicBridgeScript?.invoke()
            removePublicBridgeScript = registrar.register(
                webView,
                LukerBridgePolicy.buildPublicBridgeBootstrapScript(),
                setOf("*"),
            )
        } else {
            Log.w(tag, "WebView DOCUMENT_START_SCRIPT unavailable; using origin-checked LukerAndroid bridge")
            LukerDebugTrail.append("native", "js-bridge mode=legacy-origin-checked reason=no-document-start-script")
            webView.addJavascriptInterface(legacyBridge, "LukerAndroid")
        }
    }

    internal fun syncPrivilegedBridgeRegistration(appOrigin: String) {
        removePrivilegedBridgeScript?.invoke()
        removePrivilegedBridgeScript = null
        val allowedOrigins = LukerBridgePolicy.allowedAppOrigins(appOrigin)
        if (allowedOrigins.isEmpty()) {
            privilegedBridgeSecret.set(null)
            return
        }
        val registrar = documentStartScriptRegistrar
        if (!this::webView.isInitialized || !registrar.isSupported()) {
            privilegedBridgeSecret.set(null)
            return
        }
        val secret = LukerBridgePolicy.generateSecret()
        privilegedBridgeSecret.set(secret)
        removePrivilegedBridgeScript = registrar.register(
            webView,
            LukerBridgePolicy.buildPrivilegedBridgeBootstrapScript(secret),
            allowedOrigins,
        )
    }

    internal fun currentPrivilegedBridgeSecret(): String? = privilegedBridgeSecret.get()

    private fun revokePrivilegedBridge() {
        removePrivilegedBridgeScript?.invoke()
        removePrivilegedBridgeScript = null
        privilegedBridgeSecret.set(null)
    }

    private fun updateCurrentMainFrameUrl(url: String?) {
        currentWebViewUrl = url
        currentMainFrameOrigin.set(LukerExternalLinkPolicy.originOf(url))
    }

    private fun authorizePrivilegedBridgeCall(bridgeToken: String?, methodName: String): Boolean {
        val appOrigin = resolveAppOrigin()
        val mainOrigin = currentMainFrameOrigin.get()
        val allowed = LukerBridgePolicy.authorizePrivilegedCall(
            providedToken = bridgeToken,
            expectedSecret = privilegedBridgeSecret.get(),
            currentMainFrameOrigin = mainOrigin,
            appOrigin = appOrigin,
        )
        if (!allowed) {
            Log.w(tag, "Blocked privileged JS bridge call '$methodName' (mainOrigin='$mainOrigin', appOrigin='$appOrigin')")
            LukerDebugTrail.append("native", "js-bridge-deny method=$methodName mainOrigin=$mainOrigin appOrigin=$appOrigin")
        }
        return allowed
    }

    private fun isLiveWebViewOriginAuthorized(appOrigin: String): Boolean {
        val mainOrigin = currentMainFrameOrigin.get()
        if (!LukerBridgePolicy.isMainFrameAuthorized(mainOrigin, appOrigin)) {
            return false
        }
        val liveUrl = if (Looper.myLooper() == Looper.getMainLooper() && this::webView.isInitialized) {
            webView.url
        } else {
            currentWebViewUrl
        }
        if (!liveUrl.isNullOrBlank() && !LukerBridgePolicy.isUrlMatchingAppOrigin(liveUrl, appOrigin)) {
            return false
        }
        return true
    }

    private fun authorizeLegacyPrivilegedBridgeCall(methodName: String): Boolean {
        val appOrigin = resolveAppOrigin()
        val allowed = isLiveWebViewOriginAuthorized(appOrigin)
        if (!allowed) {
            val mainOrigin = currentMainFrameOrigin.get()
            Log.w(tag, "Blocked legacy JS bridge call '$methodName' (mainOrigin='$mainOrigin', appOrigin='$appOrigin')")
            LukerDebugTrail.append("native", "js-bridge-legacy-deny method=$methodName mainOrigin=$mainOrigin appOrigin=$appOrigin")
        }
        return allowed
    }

    private inner class LukerAndroidPublicBridge {
        @JavascriptInterface
        fun saveFileFromDataUrl(dataUrl: String?, suggestedName: String?, mimeType: String?) {
            if (dataUrl.isNullOrBlank()) {
                return
            }
            val parsed = parseDataUrl(dataUrl) ?: run {
                runOnUiThread { Toast.makeText(this@MainActivity, getString(R.string.download_failed), Toast.LENGTH_SHORT).show() }
                return
            }
            val resolvedName = sanitizeFileName(suggestedName)
            val resolvedMime = if (mimeType.isNullOrBlank()) parsed.first else mimeType
            runOnUiThread { requestSaveFile(parsed.second, resolvedName, resolvedMime) }
        }

        @JavascriptInterface
        fun setImmersiveModeEnabled(enabled: Boolean) {
            runOnUiThread {
                immersiveModeSource = "user"
                applyImmersiveMode(enabled)
            }
        }

        @JavascriptInterface
        fun setImmersiveModeEnabledWithSource(enabled: Boolean, source: String?) {
            runOnUiThread {
                immersiveModeSource = if (source.isNullOrBlank()) "user" else source
                applyImmersiveMode(enabled)
            }
        }

        @JavascriptInterface
        fun setSystemBarsColor(statusBarColor: String?, navigationBarColor: String?) {
            val parsedStatus = parseCssColor(statusBarColor)
            val parsedNavigation = parseCssColor(navigationBarColor) ?: parsedStatus
            if (parsedStatus == null && parsedNavigation == null) {
                return
            }
            runOnUiThread {
                applySystemBarsColor(parsedStatus, parsedNavigation)
            }
        }
    }

    private fun executeGetSupportedAbis(): String =
        JSONArray(Build.SUPPORTED_ABIS.toList()).toString()

    private fun executeInstallApkFromUrl(downloadUrl: String?, suggestedName: String?, verifyLiveUiOrigin: Boolean = false) {
        val url = downloadUrl?.trim().orEmpty()
        if (url.isEmpty()) {
            return
        }
        runOnUiThread {
            if (verifyLiveUiOrigin && !isLiveWebViewOriginAuthorized(resolveAppOrigin())) return@runOnUiThread
            enqueueApkInstallDownload(url, suggestedName)
        }
    }

    private fun executeSaveFileFromUrl(requestJson: String?, verifyLiveUiOrigin: Boolean = false) {
        val req = parseSaveFileFromUrlRequest(requestJson) ?: run {
            runOnUiThread { Toast.makeText(this@MainActivity, getString(R.string.download_failed), Toast.LENGTH_SHORT).show() }
            return
        }
        runOnUiThread {
            if (verifyLiveUiOrigin && !isLiveWebViewOriginAuthorized(resolveAppOrigin())) return@runOnUiThread
            enqueueStreamRequest(req)
        }
    }

    private fun executeNotifyMessageFinished(rawTitle: String?, rawBody: String?, verifyLiveUiOrigin: Boolean = false) {
        runOnUiThread {
            if (verifyLiveUiOrigin && !isLiveWebViewOriginAuthorized(resolveAppOrigin())) return@runOnUiThread
            showMessageCompletionNotification(rawTitle, rawBody)
        }
    }

    private fun executeNotifyMessageProgress(rawTitle: String?, rawBody: String?, verifyLiveUiOrigin: Boolean = false) {
        runOnUiThread {
            if (verifyLiveUiOrigin && !isLiveWebViewOriginAuthorized(resolveAppOrigin())) return@runOnUiThread
            showMessageProgressNotification(rawTitle, rawBody)
        }
    }

    private fun executeClearMessageProgressNotification(verifyLiveUiOrigin: Boolean = false) {
        runOnUiThread {
            if (verifyLiveUiOrigin && !isLiveWebViewOriginAuthorized(resolveAppOrigin())) return@runOnUiThread
            clearMessageProgressNotificationInternal()
        }
    }

    private fun executeSetBackgroundKeepAliveEnabled(enabled: Boolean, verifyLiveUiOrigin: Boolean = false) {
        runOnUiThread {
            if (verifyLiveUiOrigin && !isLiveWebViewOriginAuthorized(resolveAppOrigin())) return@runOnUiThread
            applyBackgroundKeepAlive(enabled)
        }
    }

    private fun executeSetGenerationActive(active: Boolean, verifyLiveUiOrigin: Boolean = false) {
        runOnUiThread {
            if (verifyLiveUiOrigin && !isLiveWebViewOriginAuthorized(resolveAppOrigin())) return@runOnUiThread
            applyGenerationActive(active)
        }
    }

    private fun executeSetDebugRecordingEnabled(enabled: Boolean): Boolean {
        LukerAndroidDebugConfig.setEnabled(applicationContext, enabled)
        LukerLogcatTail.setEnabled(applicationContext, enabled)
        LukerDebugTrail.append("native", "debug-recording $enabled")

        val targetMode = if (enabled) {
            LukerCdpCollector.Mode.FULL_RECORDING
        } else {
            LukerCdpCollector.Mode.METRICS_ONLY
        }
        if (!LukerCdpCollector.started) {
            return if (enabled) {
                (application as? LukerApplication)?.armWebViewCdp(targetMode)
                true
            } else {
                false
            }
        }
        val hotSwitched = LukerCdpCollector.setMode(targetMode)
        return !hotSwitched
    }

    private fun executeGetNativeHealthSnapshot(): String =
        LukerNativeHealthStore.shared.buildHealthSnapshotJson(applicationContext)

    private fun executeConsumePendingRendererExit(): String? =
        LukerNativeHealthStore.shared.consumePendingRendererExitJson()

    private fun executeIsDebugRecordingEnabled(): Boolean =
        LukerAndroidDebugConfig.isEnabled(applicationContext)

    private fun executePushDebugTrail(category: String?, text: String?) {
        LukerDebugTrail.append(category.orEmpty(), text.orEmpty())
    }

    private fun executeWriteStartupDiagnostics(json: String?) {
        LukerStartupDiagnostics.write(json.orEmpty())
    }

    private fun executeExportDiagnosticsBundle() {
        exportAndShareDiagnosticsBundle(R.string.debug_export_share_subject)
    }

    private fun executeCaptureHeapSnapshot(): Boolean {
        if (!LukerCdpCapture.tryBeginHeapCapture()) return false
        val target = File(captureDir(), "luker-heap-${captureStamp()}.heapsnapshot")
        val origin = resolveCurrentCaptureOrigin()
        startCaptureThread("luker-heap-capture") {
            try {
                LukerCdpCapture.captureHeapSnapshot(Process.myPid(), origin, target)
                LukerCdpCapture.endHeapCapture()
                enqueueLocalFileRequest(target, target.name, "application/octet-stream")
                notifyDebugCapture("onCaptureReady", "heap")
            } catch (t: Throwable) {
                LukerCdpCapture.endHeapCapture()
                LukerDebugTrail.append("native", "cdp-capture state=heap-fail err=${t.message ?: t.javaClass.simpleName}")
                notifyDebugCapture("onCaptureFailed", "heap", t.message ?: t.javaClass.simpleName)
            }
        }
        return true
    }

    private fun executeStartPerformanceTrace(): Boolean {
        val attempt = LukerCdpCapture.claimTraceStart() ?: return false
        try {
            val target = File(captureDir(), "luker-trace-${captureStamp()}.json")
            val origin = resolveCurrentCaptureOrigin()
            startCaptureThread("luker-trace-start") {
                try {
                    LukerCdpCapture.runTraceStart(attempt, Process.myPid(), origin, target)
                    notifyDebugCapture("onCaptureStateChanged")
                } catch (t: Throwable) {
                    LukerDebugTrail.append("native", "cdp-capture state=trace-start-fail err=${t.message ?: t.javaClass.simpleName}")
                    notifyDebugCapture("onCaptureFailed", "trace", t.message ?: t.javaClass.simpleName)
                }
            }
        } catch (t: Throwable) {
            LukerCdpCapture.cancelPendingTraceStart(attempt)
            throw t
        }
        return true
    }

    private fun executeStopPerformanceTrace(): Boolean {
        if (!LukerCdpCapture.isTraceRecording()) return false
        startCaptureThread("luker-trace-stop") {
            try {
                val file = LukerCdpCapture.stopTrace()
                if (file == null) {
                    notifyDebugCapture("onCaptureStateChanged")
                } else {
                    enqueueLocalFileRequest(file, file.name, "application/json", deleteOnSuccess = false)
                    notifyDebugCapture("onCaptureReady", "trace")
                }
            } catch (t: Throwable) {
                LukerDebugTrail.append("native", "cdp-capture state=trace-stop-fail err=${t.message ?: t.javaClass.simpleName}")
                notifyDebugCapture("onCaptureFailed", "trace", t.message ?: t.javaClass.simpleName)
            }
        }
        return true
    }

    private fun executeIsPerformanceTraceRecording(): Boolean =
        LukerCdpCapture.isTraceRecording()

    private fun executeSetOpenExternalLinksInBrowser(enabled: Boolean) {
        LukerExternalLinkSettings.setOpenExternally(enabled)
    }

    private fun executeGetEndpoint(): String {
        val selection = LukerEndpointConfig.load(applicationContext)
        return JSONObject()
            .put("baseUrl", selection.resolveBaseUrlOrNull() ?: JSONObject.NULL)
            .put("usesLocalRuntime", selection.usesDefaultLocalRuntime)
            .put("isLiteBuild", selection.isLite)
            .toString()
    }

    private fun executeOpenEndpointSettings(verifyLiveUiOrigin: Boolean = false) {
        runOnUiThread {
            if (verifyLiveUiOrigin && !isLiveWebViewOriginAuthorized(resolveAppOrigin())) return@runOnUiThread
            showEndpointDialog()
        }
    }

    private fun executeReloadWebView(verifyLiveUiOrigin: Boolean = false) {
        runOnUiThread {
            if (verifyLiveUiOrigin && !isLiveWebViewOriginAuthorized(resolveAppOrigin())) return@runOnUiThread
            if (LukerEndpointConfig.load(applicationContext).needsEndpointSetup) {
                bootstrapConfiguredEndpoint()
                return@runOnUiThread
            }
            if (this@MainActivity::webView.isInitialized) {
                webView.reload()
            }
        }
    }

    private fun executeGetDataDirectory(): String {
        val selection = LukerEndpointConfig.load(applicationContext)
        return buildDataDirectoryBridgeJson(applicationContext, selection)
    }

    private fun executeChooseDataDirectory(verifyLiveUiOrigin: Boolean = false) {
        runOnUiThread {
            if (verifyLiveUiOrigin && !isLiveWebViewOriginAuthorized(resolveAppOrigin())) return@runOnUiThread
            if (this@MainActivity::dataLocationCoordinator.isInitialized && !isFinishing && !isDestroyed) {
                dataLocationCoordinator.startInAppChangeFlow()
            } else {
                dispatchDataDirectoryResult(restarting = false, canceled = true, error = null)
            }
        }
    }

    private inner class LukerAndroidPrivilegedBridge {
        @JavascriptInterface
        fun getSupportedAbis(bridgeToken: String?): String =
            if (authorizePrivilegedBridgeCall(bridgeToken, "getSupportedAbis")) executeGetSupportedAbis() else "[]"

        @JavascriptInterface
        fun installApkFromUrl(bridgeToken: String?, downloadUrl: String?, suggestedName: String?) {
            if (authorizePrivilegedBridgeCall(bridgeToken, "installApkFromUrl")) {
                executeInstallApkFromUrl(downloadUrl, suggestedName)
            }
        }

        @JavascriptInterface
        fun saveFileFromUrl(bridgeToken: String?, requestJson: String?) {
            if (authorizePrivilegedBridgeCall(bridgeToken, "saveFileFromUrl")) {
                executeSaveFileFromUrl(requestJson)
            }
        }

        @JavascriptInterface
        fun notifyMessageFinished(bridgeToken: String?, rawTitle: String?, rawBody: String?) {
            if (authorizePrivilegedBridgeCall(bridgeToken, "notifyMessageFinished")) {
                executeNotifyMessageFinished(rawTitle, rawBody)
            }
        }

        @JavascriptInterface
        fun notifyMessageProgress(bridgeToken: String?, rawTitle: String?, rawBody: String?) {
            if (authorizePrivilegedBridgeCall(bridgeToken, "notifyMessageProgress")) {
                executeNotifyMessageProgress(rawTitle, rawBody)
            }
        }

        @JavascriptInterface
        fun clearMessageProgressNotification(bridgeToken: String?) {
            if (authorizePrivilegedBridgeCall(bridgeToken, "clearMessageProgressNotification")) {
                executeClearMessageProgressNotification()
            }
        }

        @JavascriptInterface
        fun setBackgroundKeepAliveEnabled(bridgeToken: String?, enabled: Boolean) {
            if (authorizePrivilegedBridgeCall(bridgeToken, "setBackgroundKeepAliveEnabled")) {
                executeSetBackgroundKeepAliveEnabled(enabled)
            }
        }

        @JavascriptInterface
        fun setGenerationActive(bridgeToken: String?, active: Boolean) {
            if (authorizePrivilegedBridgeCall(bridgeToken, "setGenerationActive")) {
                executeSetGenerationActive(active)
            }
        }

        @JavascriptInterface
        fun setDebugRecordingEnabled(bridgeToken: String?, enabled: Boolean): Boolean =
            if (authorizePrivilegedBridgeCall(bridgeToken, "setDebugRecordingEnabled")) executeSetDebugRecordingEnabled(enabled) else false

        @JavascriptInterface
        fun getNativeHealthSnapshot(bridgeToken: String?): String =
            if (authorizePrivilegedBridgeCall(bridgeToken, "getNativeHealthSnapshot")) executeGetNativeHealthSnapshot() else ""

        @JavascriptInterface
        fun consumePendingRendererExit(bridgeToken: String?): String? =
            if (authorizePrivilegedBridgeCall(bridgeToken, "consumePendingRendererExit")) executeConsumePendingRendererExit() else null

        @JavascriptInterface
        fun isDebugRecordingEnabled(bridgeToken: String?): Boolean =
            if (authorizePrivilegedBridgeCall(bridgeToken, "isDebugRecordingEnabled")) executeIsDebugRecordingEnabled() else false

        @JavascriptInterface
        fun pushDebugTrail(bridgeToken: String?, category: String?, text: String?) {
            if (authorizePrivilegedBridgeCall(bridgeToken, "pushDebugTrail")) {
                executePushDebugTrail(category, text)
            }
        }

        @JavascriptInterface
        fun writeStartupDiagnostics(bridgeToken: String?, json: String?) {
            if (authorizePrivilegedBridgeCall(bridgeToken, "writeStartupDiagnostics")) {
                executeWriteStartupDiagnostics(json)
            }
        }

        @JavascriptInterface
        fun exportDiagnosticsBundle(bridgeToken: String?) {
            if (authorizePrivilegedBridgeCall(bridgeToken, "exportDiagnosticsBundle")) {
                executeExportDiagnosticsBundle()
            }
        }

        @JavascriptInterface
        fun captureHeapSnapshot(bridgeToken: String?): Boolean =
            if (authorizePrivilegedBridgeCall(bridgeToken, "captureHeapSnapshot")) executeCaptureHeapSnapshot() else false

        @JavascriptInterface
        fun startPerformanceTrace(bridgeToken: String?): Boolean =
            if (authorizePrivilegedBridgeCall(bridgeToken, "startPerformanceTrace")) executeStartPerformanceTrace() else false

        @JavascriptInterface
        fun stopPerformanceTrace(bridgeToken: String?): Boolean =
            if (authorizePrivilegedBridgeCall(bridgeToken, "stopPerformanceTrace")) executeStopPerformanceTrace() else false

        @JavascriptInterface
        fun isPerformanceTraceRecording(bridgeToken: String?): Boolean =
            if (authorizePrivilegedBridgeCall(bridgeToken, "isPerformanceTraceRecording")) executeIsPerformanceTraceRecording() else false

        @JavascriptInterface
        fun setOpenExternalLinksInBrowser(bridgeToken: String?, enabled: Boolean) {
            if (authorizePrivilegedBridgeCall(bridgeToken, "setOpenExternalLinksInBrowser")) {
                executeSetOpenExternalLinksInBrowser(enabled)
            }
        }

        @JavascriptInterface
        fun getEndpoint(bridgeToken: String?): String =
            if (authorizePrivilegedBridgeCall(bridgeToken, "getEndpoint")) executeGetEndpoint() else ""

        @JavascriptInterface
        fun openEndpointSettings(bridgeToken: String?) {
            if (authorizePrivilegedBridgeCall(bridgeToken, "openEndpointSettings")) {
                executeOpenEndpointSettings()
            }
        }

        @JavascriptInterface
        fun reloadWebView(bridgeToken: String?) {
            if (authorizePrivilegedBridgeCall(bridgeToken, "reloadWebView")) {
                executeReloadWebView()
            }
        }

        @JavascriptInterface
        fun getDataDirectory(bridgeToken: String?): String =
            if (authorizePrivilegedBridgeCall(bridgeToken, "getDataDirectory")) executeGetDataDirectory() else ""

        @JavascriptInterface
        fun chooseDataDirectory(bridgeToken: String?) {
            if (authorizePrivilegedBridgeCall(bridgeToken, "chooseDataDirectory")) {
                executeChooseDataDirectory()
            }
        }
    }

    private inner class LukerAndroidLegacyBridge {
        @JavascriptInterface
        fun saveFileFromDataUrl(dataUrl: String?, suggestedName: String?, mimeType: String?) =
            publicBridge.saveFileFromDataUrl(dataUrl, suggestedName, mimeType)

        @JavascriptInterface
        fun setImmersiveModeEnabled(enabled: Boolean) =
            publicBridge.setImmersiveModeEnabled(enabled)

        @JavascriptInterface
        fun setImmersiveModeEnabledWithSource(enabled: Boolean, source: String?) =
            publicBridge.setImmersiveModeEnabledWithSource(enabled, source)

        @JavascriptInterface
        fun setSystemBarsColor(statusBarColor: String?, navigationBarColor: String?) =
            publicBridge.setSystemBarsColor(statusBarColor, navigationBarColor)

        @JavascriptInterface
        fun getSupportedAbis(): String =
            if (authorizeLegacyPrivilegedBridgeCall("getSupportedAbis")) executeGetSupportedAbis() else "[]"

        @JavascriptInterface
        fun installApkFromUrl(downloadUrl: String?, suggestedName: String?) {
            if (authorizeLegacyPrivilegedBridgeCall("installApkFromUrl")) {
                executeInstallApkFromUrl(downloadUrl, suggestedName, verifyLiveUiOrigin = true)
            }
        }

        @JavascriptInterface
        fun saveFileFromUrl(requestJson: String?) {
            if (authorizeLegacyPrivilegedBridgeCall("saveFileFromUrl")) {
                executeSaveFileFromUrl(requestJson, verifyLiveUiOrigin = true)
            }
        }

        @JavascriptInterface
        fun notifyMessageFinished(rawTitle: String?, rawBody: String?) {
            if (authorizeLegacyPrivilegedBridgeCall("notifyMessageFinished")) {
                executeNotifyMessageFinished(rawTitle, rawBody, verifyLiveUiOrigin = true)
            }
        }

        @JavascriptInterface
        fun notifyMessageProgress(rawTitle: String?, rawBody: String?) {
            if (authorizeLegacyPrivilegedBridgeCall("notifyMessageProgress")) {
                executeNotifyMessageProgress(rawTitle, rawBody, verifyLiveUiOrigin = true)
            }
        }

        @JavascriptInterface
        fun clearMessageProgressNotification() {
            if (authorizeLegacyPrivilegedBridgeCall("clearMessageProgressNotification")) {
                executeClearMessageProgressNotification(verifyLiveUiOrigin = true)
            }
        }

        @JavascriptInterface
        fun setBackgroundKeepAliveEnabled(enabled: Boolean) {
            if (authorizeLegacyPrivilegedBridgeCall("setBackgroundKeepAliveEnabled")) {
                executeSetBackgroundKeepAliveEnabled(enabled, verifyLiveUiOrigin = true)
            }
        }

        @JavascriptInterface
        fun setGenerationActive(active: Boolean) {
            if (authorizeLegacyPrivilegedBridgeCall("setGenerationActive")) {
                executeSetGenerationActive(active, verifyLiveUiOrigin = true)
            }
        }

        @JavascriptInterface
        fun setDebugRecordingEnabled(enabled: Boolean): Boolean =
            if (authorizeLegacyPrivilegedBridgeCall("setDebugRecordingEnabled")) executeSetDebugRecordingEnabled(enabled) else false

        @JavascriptInterface
        fun getNativeHealthSnapshot(): String =
            if (authorizeLegacyPrivilegedBridgeCall("getNativeHealthSnapshot")) executeGetNativeHealthSnapshot() else ""

        @JavascriptInterface
        fun consumePendingRendererExit(): String? =
            if (authorizeLegacyPrivilegedBridgeCall("consumePendingRendererExit")) executeConsumePendingRendererExit() else null

        @JavascriptInterface
        fun isDebugRecordingEnabled(): Boolean =
            if (authorizeLegacyPrivilegedBridgeCall("isDebugRecordingEnabled")) executeIsDebugRecordingEnabled() else false

        @JavascriptInterface
        fun pushDebugTrail(category: String?, text: String?) {
            if (authorizeLegacyPrivilegedBridgeCall("pushDebugTrail")) {
                executePushDebugTrail(category, text)
            }
        }

        @JavascriptInterface
        fun writeStartupDiagnostics(json: String?) {
            if (authorizeLegacyPrivilegedBridgeCall("writeStartupDiagnostics")) {
                executeWriteStartupDiagnostics(json)
            }
        }

        @JavascriptInterface
        fun exportDiagnosticsBundle() {
            if (authorizeLegacyPrivilegedBridgeCall("exportDiagnosticsBundle")) {
                executeExportDiagnosticsBundle()
            }
        }

        @JavascriptInterface
        fun captureHeapSnapshot(): Boolean =
            if (authorizeLegacyPrivilegedBridgeCall("captureHeapSnapshot")) executeCaptureHeapSnapshot() else false

        @JavascriptInterface
        fun startPerformanceTrace(): Boolean =
            if (authorizeLegacyPrivilegedBridgeCall("startPerformanceTrace")) executeStartPerformanceTrace() else false

        @JavascriptInterface
        fun stopPerformanceTrace(): Boolean =
            if (authorizeLegacyPrivilegedBridgeCall("stopPerformanceTrace")) executeStopPerformanceTrace() else false

        @JavascriptInterface
        fun isPerformanceTraceRecording(): Boolean =
            if (authorizeLegacyPrivilegedBridgeCall("isPerformanceTraceRecording")) executeIsPerformanceTraceRecording() else false

        @JavascriptInterface
        fun setOpenExternalLinksInBrowser(enabled: Boolean) {
            if (authorizeLegacyPrivilegedBridgeCall("setOpenExternalLinksInBrowser")) {
                executeSetOpenExternalLinksInBrowser(enabled)
            }
        }

        @JavascriptInterface
        fun getEndpoint(): String =
            if (authorizeLegacyPrivilegedBridgeCall("getEndpoint")) executeGetEndpoint() else ""

        @JavascriptInterface
        fun openEndpointSettings() {
            if (authorizeLegacyPrivilegedBridgeCall("openEndpointSettings")) {
                executeOpenEndpointSettings(verifyLiveUiOrigin = true)
            }
        }

        @JavascriptInterface
        fun reloadWebView() {
            if (authorizeLegacyPrivilegedBridgeCall("reloadWebView")) {
                executeReloadWebView(verifyLiveUiOrigin = true)
            }
        }

        @JavascriptInterface
        fun getDataDirectory(): String =
            if (authorizeLegacyPrivilegedBridgeCall("getDataDirectory")) executeGetDataDirectory() else ""

        @JavascriptInterface
        fun chooseDataDirectory() {
            if (authorizeLegacyPrivilegedBridgeCall("chooseDataDirectory")) {
                executeChooseDataDirectory(verifyLiveUiOrigin = true)
            }
        }
    }

    private val captureSequence = AtomicLong(0L)

    private fun captureDir(): File = File(filesDir, LukerCdpCollector.CDP_DIR_NAME)

    private fun captureStamp(): String {
        val ts = SimpleDateFormat("yyyyMMdd-HHmmss-SSS", Locale.US).format(Date())
        val seq = captureSequence.incrementAndGet()
        return "$ts-$seq"
    }

    private fun startCaptureThread(name: String, body: () -> Unit) {
        Thread(body, name).apply { isDaemon = true }.start()
    }

    /**
     * Reports a capture outcome to the page. `evaluateJavascript` runs on the
     * UI thread, so the call is posted there; the page may have navigated away
     * in the meantime, hence the `window.LukerDebugCapture &&` guard.
     */
    private fun dispatchNativeHealthEvent(detail: JSONObject) {
        if (!this::webView.isInitialized || isDestroyed) return
        val script = "window.dispatchEvent(new CustomEvent('luker:native-health', { detail: $detail }));"
        webView.post {
            if (!isDestroyed && !isFinishing && this::webView.isInitialized) {
                webView.evaluateJavascript(script, null)
            }
        }
    }

    private fun notifyDebugCapture(fn: String, kind: String? = null, message: String? = null) {
        if (!this::webView.isInitialized || isDestroyed) return
        val args = when {
            kind == null -> ""
            message == null -> JSONObject.quote(kind)
            else -> "${JSONObject.quote(kind)}, ${JSONObject.quote(message)}"
        }
        val script = "window.LukerDebugCapture && window.LukerDebugCapture.$fn($args);"
        webView.post {
            if (!isDestroyed && this::webView.isInitialized) {
                webView.evaluateJavascript(script, null)
            }
        }
    }

    private var lastAppliedStatusBarColor: Int? = null
    private var lastAppliedNavigationBarColor: Int? = null

    private fun isGenerationKeepAliveHeld(): Boolean {
        return backgroundKeepAliveEnabled && generationActive
    }

    private fun shouldForceWebViewVisibleInBackground(): Boolean {
        return isGenerationKeepAliveHeld() && activityStopped && !activityForeground && !isFinishing && !isDestroyed
    }

    private fun resetActiveGenerationState() {
        clearMessageProgressNotificationInternal()
        if (generationActive) {
            generationActive = false
            syncWebViewRendererPriority()
            syncKeepAliveService()
        }
        releaseForcedWebViewVisibleIfStopped()
    }

    private fun applyBackgroundKeepAlive(enabled: Boolean) {
        val changed = backgroundKeepAliveEnabled != enabled
        backgroundKeepAliveEnabled = enabled
        if (!enabled) {
            generationActive = false
            releaseForcedWebViewVisibleIfStopped()
        }
        if (changed) {
            LukerDebugTrail.append("native", "keepalive enabled=$enabled")
        }
        syncWebViewRendererPriority()
        syncKeepAliveService()
        if (shouldForceWebViewVisibleInBackground()) {
            scheduleForceWebViewVisible()
        }
    }

    private fun applyGenerationActive(active: Boolean) {
        if (generationActive == active) {
            return
        }
        generationActive = active
        LukerDebugTrail.append(
            "native",
            "keepalive generationActive=$active enabled=$backgroundKeepAliveEnabled",
        )
        syncWebViewRendererPriority()
        syncKeepAliveService()
        if (shouldForceWebViewVisibleInBackground()) {
            scheduleForceWebViewVisible()
        } else {
            releaseForcedWebViewVisibleIfStopped()
        }
    }

    private fun isRemoteKeepAliveActive(
        selection: LukerEndpointConfig.Selection = LukerEndpointConfig.load(applicationContext),
    ): Boolean {
        return !selection.usesDefaultLocalRuntime &&
            selection.hasConfiguredEndpoint &&
            backgroundKeepAliveEnabled
    }

    private fun syncEndpointStatusNotification(
        selection: LukerEndpointConfig.Selection = LukerEndpointConfig.load(applicationContext),
    ) {
        LukerEndpointStatusNotification.sync(
            applicationContext,
            selection = selection,
            suppressed = isRemoteKeepAliveActive(selection),
        )
    }

    private fun syncKeepAliveService(
        selection: LukerEndpointConfig.Selection = LukerEndpointConfig.load(applicationContext),
    ) {
        val holdGeneration = isGenerationKeepAliveHeld()
        if (selection.usesDefaultLocalRuntime) {
            LukerEndpointStatusNotification.clear(applicationContext)
            if (holdGeneration) {
                localGenerationServiceElevated = true
                LukerRuntimeForegroundService.start(
                    applicationContext,
                    remoteMode = false,
                    generationActive = true,
                )
            } else if (localGenerationServiceElevated) {
                localGenerationServiceElevated = false
                LukerRuntimeForegroundService.start(
                    applicationContext,
                    remoteMode = false,
                    generationActive = false,
                )
            }
            return
        }
        localGenerationServiceElevated = false
        if (isRemoteKeepAliveActive(selection)) {
            LukerEndpointStatusNotification.clear(applicationContext)
            LukerRuntimeForegroundService.start(
                applicationContext,
                remoteMode = true,
                generationActive = holdGeneration,
            )
        } else {
            LukerRuntimeForegroundService.stop(applicationContext)
            LukerEndpointStatusNotification.sync(applicationContext, selection)
        }
    }

    private fun syncWebViewRendererPriority() {
        if (!this::webView.isInitialized) return
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val waivedWhenNotVisible = !isGenerationKeepAliveHeld()
            runCatching {
                webView.setRendererPriorityPolicy(
                    WebView.RENDERER_PRIORITY_IMPORTANT,
                    waivedWhenNotVisible,
                )
            }.onFailure { t ->
                Log.w(tag, "Failed to update WebView renderer priority policy", t)
            }
        }
    }

    private fun applyForcedWebViewVisible() {
        if (!shouldForceWebViewVisibleInBackground()) return
        if (!this::webView.isInitialized) return
        try {
            webView.dispatchWindowVisibilityChanged(View.VISIBLE)
            forcedWebViewVisibleActive = true
        } catch (t: Throwable) {
            Log.w(tag, "Failed to force WebView VISIBLE for background keep-alive", t)
        }
    }

    private fun cancelForceWebViewVisibleCallbacks() {
        if (!this::webView.isInitialized) return
        webView.removeCallbacks(forceWebViewVisibleRunnable)
        webView.removeCallbacks(forceWebViewVisibleRetryRunnable)
    }

    private fun releaseForcedWebViewVisibleIfStopped() {
        cancelForceWebViewVisibleCallbacks()
        if (!forcedWebViewVisibleActive) return
        forcedWebViewVisibleActive = false
        if (activityStopped && !activityForeground && !isFinishing && !isDestroyed && this::webView.isInitialized) {
            try {
                webView.dispatchWindowVisibilityChanged(View.GONE)
            } catch (t: Throwable) {
                Log.w(tag, "Failed to restore WebView GONE after generation keep-alive release", t)
            }
        }
    }

    private fun scheduleForceWebViewVisible() {
        if (!shouldForceWebViewVisibleInBackground()) return
        if (!this::webView.isInitialized) return
        cancelForceWebViewVisibleCallbacks()
        // Dispatch early before OS freezer grace windows elapse, then re-assert
        // after ViewRootImpl finishes asynchronous window-hide traversal.
        webView.postDelayed(forceWebViewVisibleRunnable, 300L)
        webView.postDelayed(forceWebViewVisibleRetryRunnable, 1000L)
    }

    private fun setWebBackgroundState(inBackground: Boolean) {
        if (!this::webView.isInitialized || isDestroyed) return
        val flag = if (inBackground) "true" else "false"
        val script = """
            (function() {
                try {
                    var styleId = 'luker-android-background-style';
                    if ($flag && !document.getElementById(styleId)) {
                        var parent = document.head || document.documentElement;
                        if (parent) {
                            var style = document.createElement('style');
                            style.id = styleId;
                            style.textContent =
                                'html.luker-android-background *, html.luker-android-background *::before, html.luker-android-background *::after {' +
                                ' animation-play-state: paused !important; transition-duration: 0s !important; }' +
                                ' html.luker-android-background * { backdrop-filter: none !important; -webkit-backdrop-filter: none !important; }';
                            parent.appendChild(style);
                        }
                    }
                    if (document.documentElement) {
                        document.documentElement.classList.toggle('luker-android-background', $flag);
                    }
                    if (typeof document.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
                        document.dispatchEvent(new CustomEvent('luker:backgroundchange', { detail: { inBackground: $flag } }));
                    }
                } catch (_) {}
            })();
        """.trimIndent()
        webView.post {
            if (!isDestroyed && this::webView.isInitialized) {
                webView.evaluateJavascript(script, null)
            }
        }
    }

    private fun applySystemBarsColor(statusBarColor: Int?, navigationBarColor: Int?) {
        val opaqueStatus = statusBarColor?.let { it or 0xFF000000.toInt() }
        val opaqueNavigation = navigationBarColor?.let { it or 0xFF000000.toInt() }
        opaqueStatus?.let { lastAppliedStatusBarColor = it }
        opaqueNavigation?.let { lastAppliedNavigationBarColor = it }
        if (immersiveModeEnabled) {
            return
        }
        opaqueStatus?.let { window.statusBarColor = it }
        opaqueNavigation?.let { window.navigationBarColor = it }
        val controller = WindowInsetsControllerCompat(window, window.decorView)
        opaqueStatus?.let { controller.isAppearanceLightStatusBars = isLightColor(it) }
        opaqueNavigation?.let { controller.isAppearanceLightNavigationBars = isLightColor(it) }
    }

    private fun reapplyLastSystemBarsColor() {
        if (lastAppliedStatusBarColor == null && lastAppliedNavigationBarColor == null) {
            return
        }
        applySystemBarsColor(lastAppliedStatusBarColor, lastAppliedNavigationBarColor)
    }

    private fun isLightColor(color: Int): Boolean {
        val r = ((color shr 16) and 0xFF) / 255.0
        val g = ((color shr 8) and 0xFF) / 255.0
        val b = (color and 0xFF) / 255.0
        val luma = 0.2126 * r + 0.7152 * g + 0.0722 * b
        return luma > 0.6
    }

    private fun parseCssColor(raw: String?): Int? {
        val trimmed = raw?.trim().orEmpty()
        if (trimmed.isEmpty()) return null

        if (trimmed.startsWith("#")) {
            return runCatching { android.graphics.Color.parseColor(trimmed) }.getOrNull()
        }

        val rgbaMatch = Regex(
            "^rgba?\\(\\s*(\\d+)[ ,]+(\\d+)[ ,]+(\\d+)(?:[ ,/]+([0-9]*\\.?[0-9]+%?))?\\s*\\)$",
            RegexOption.IGNORE_CASE,
        ).matchEntire(trimmed) ?: return null

        val r = rgbaMatch.groupValues[1].toIntOrNull()?.coerceIn(0, 255) ?: return null
        val g = rgbaMatch.groupValues[2].toIntOrNull()?.coerceIn(0, 255) ?: return null
        val b = rgbaMatch.groupValues[3].toIntOrNull()?.coerceIn(0, 255) ?: return null
        val alphaRaw = rgbaMatch.groupValues.getOrNull(4)?.takeIf { it.isNotEmpty() }
        val alpha = when {
            alphaRaw == null -> 255
            alphaRaw.endsWith("%") -> ((alphaRaw.removeSuffix("%").toDoubleOrNull() ?: 100.0) / 100.0 * 255.0).toInt().coerceIn(0, 255)
            else -> ((alphaRaw.toDoubleOrNull() ?: 1.0) * 255.0).toInt().coerceIn(0, 255)
        }
        return (alpha shl 24) or (r shl 16) or (g shl 8) or b
    }

    private fun showCustomFullscreenView(view: View, callback: WebChromeClient.CustomViewCallback?) {
        if (!this::fullscreenContainer.isInitialized) {
            callback?.onCustomViewHidden()
            return
        }

        if (fullscreenCustomView != null) {
            hideCustomFullscreenView()
        }

        (view.parent as? ViewGroup)?.removeView(view)

        immersiveModeEnabledBeforeCustomView = immersiveModeEnabled
        fullscreenCustomView = view
        fullscreenCustomViewCallback = callback

        fullscreenContainer.removeAllViews()
        fullscreenContainer.addView(
            view,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            ),
        )
        fullscreenContainer.visibility = View.VISIBLE
        fullscreenContainer.bringToFront()
        webView.visibility = View.GONE
        applyImmersiveMode(true)
        ViewCompat.requestApplyInsets(fullscreenContainer)
    }

    private fun hideCustomFullscreenView() {
        val callback = fullscreenCustomViewCallback
        if (fullscreenCustomView == null) {
            callback?.onCustomViewHidden()
            fullscreenCustomViewCallback = null
            return
        }

        fullscreenCustomView = null
        fullscreenCustomViewCallback = null
        fullscreenContainer.removeAllViews()
        fullscreenContainer.visibility = View.GONE
        webView.visibility = View.VISIBLE

        val restoreImmersiveMode = immersiveModeEnabledBeforeCustomView
        immersiveModeEnabledBeforeCustomView = false
        applyImmersiveMode(restoreImmersiveMode)
        syncWebImmersiveMode(restoreImmersiveMode)
        ViewCompat.requestApplyInsets(contentRoot)

        callback?.onCustomViewHidden()
    }

    private fun applyImmersiveMode(enabled: Boolean) {
        immersiveModeEnabled = enabled
        setKeyboardModeForImmersive(enabled)
        updateDisplayCutoutMode(enabled)
        WindowCompat.setDecorFitsSystemWindows(window, !enabled)
        val controller = WindowInsetsControllerCompat(window, window.decorView)
        controller.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        if (enabled) {
            controller.hide(WindowInsetsCompat.Type.systemBars())
        } else {
            controller.show(WindowInsetsCompat.Type.systemBars())
            reapplyLastSystemBarsColor()
        }
        window.decorView.post {
            ViewCompat.requestApplyInsets(window.decorView)
            if (this::contentRoot.isInitialized) {
                ViewCompat.requestApplyInsets(contentRoot)
            }
            if (this::webView.isInitialized) {
                webView.requestLayout()
            }
        }
    }

    private fun updateDisplayCutoutMode(enabled: Boolean) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.P) {
            return
        }
        val params = window.attributes
        val desiredMode = if (enabled && Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS
        } else {
            WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
        }
        if (params.layoutInDisplayCutoutMode != desiredMode) {
            params.layoutInDisplayCutoutMode = desiredMode
            window.attributes = params
        }
    }

    private fun syncWebImmersiveMode(enabled: Boolean) {
        if (!this::webView.isInitialized) {
            return
        }
        val jsEnabled = if (enabled) "true" else "false"
        webView.evaluateJavascript(
            "window.__lukerSetImmersiveModeFromNative && window.__lukerSetImmersiveModeFromNative($jsEnabled);",
            null,
        )
    }

    private fun tryWebHandleBackOrConfirmExit() {
        if (pendingBackCheck) {
            return
        }
        if (!this::webView.isInitialized) {
            triggerExitOrConfirmToast()
            return
        }
        pendingBackCheck = true
        val script = "(function(){try{return (typeof window.__lukerHandleBack === 'function') ? String(window.__lukerHandleBack()) : 'noop';}catch(e){return 'noop';}})();"
        webView.evaluateJavascript(script) { rawResult ->
            runOnUiThread {
                pendingBackCheck = false
                val result = (rawResult ?: "").trim('"', ' ', '\n', '\r', '\t').lowercase()
                if (result == "consumed") {
                    lastBackPressForExitMillis = 0L
                    return@runOnUiThread
                }
                triggerExitOrConfirmToast()
            }
        }
    }

    private fun triggerExitOrConfirmToast() {
        val now = SystemClock.elapsedRealtime()
        if (lastBackPressForExitMillis != 0L && now - lastBackPressForExitMillis <= confirmExitWindowMillis) {
            backPressedCallback.isEnabled = false
            onBackPressedDispatcher.onBackPressed()
            return
        }
        lastBackPressForExitMillis = now
        Toast.makeText(this, getString(R.string.press_back_again_to_exit), Toast.LENGTH_SHORT).show()
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus && immersiveModeEnabled) {
            applyImmersiveMode(true)
        }
        if (hasFocus && this::fullscreenContainer.isInitialized && fullscreenContainer.visibility == View.VISIBLE) {
            ViewCompat.requestApplyInsets(fullscreenContainer)
        }
        if (hasFocus && this::contentRoot.isInitialized) {
            ViewCompat.requestApplyInsets(contentRoot)
        }
    }

    override fun onStart() {
        super.onStart()
        activityStopped = false
        forcedWebViewVisibleActive = false
        cancelForceWebViewVisibleCallbacks()
        streamSaveQueue.pump()
    }

    override fun onResume() {
        super.onResume()
        activityForeground = true
        activityStopped = false
        forcedWebViewVisibleActive = false
        cancelForceWebViewVisibleCallbacks()
        setWebBackgroundState(false)
        syncMessageProgressNotificationForLifecycle()
        clearDeliveredMessageCompletionNotifications()
        if (pendingReloadAfterBackgroundRendererExit) {
            pendingReloadAfterBackgroundRendererExit = false
            LukerDebugTrail.append("native", "lifecycle onResume reload-after-background-renderer-exit")
            recreate()
            return
        }
        LukerCdpCollector.setForeground(true)
        LukerSystemProxy.refresh(this)
        (application as? LukerApplication)?.setMemoryPressureListener(memoryPressureListener)
        LukerDebugTrail.append("native", "lifecycle onResume")
    }

    override fun onPause() {
        super.onPause()
        activityForeground = false
        setWebBackgroundState(true)
        syncMessageProgressNotificationForLifecycle()
        LukerCdpCollector.setForeground(false)
        (application as? LukerApplication)?.clearMemoryPressureListener(memoryPressureListener)
        LukerDebugTrail.append("native", "lifecycle onPause")
    }

    override fun onStop() {
        super.onStop()
        activityForeground = false
        activityStopped = true
        LukerCdpCollector.setForeground(false)
        (application as? LukerApplication)?.clearMemoryPressureListener(memoryPressureListener)
        LukerDebugTrail.append("native", "lifecycle onStop")
        setWebBackgroundState(true)
        syncMessageProgressNotificationForLifecycle()
        scheduleForceWebViewVisible()
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        if (immersiveModeEnabled) {
            applyImmersiveMode(true)
        }
        window.decorView.post {
            ViewCompat.requestApplyInsets(window.decorView)
            if (this::contentRoot.isInitialized) {
                ViewCompat.requestApplyInsets(contentRoot)
                contentRoot.requestLayout()
            }
            if (this::fullscreenContainer.isInitialized && fullscreenContainer.visibility == View.VISIBLE) {
                ViewCompat.requestApplyInsets(fullscreenContainer)
                fullscreenContainer.requestLayout()
            }
            if (this::webView.isInitialized) {
                webView.requestLayout()
                syncWebImmersiveMode(immersiveModeEnabled)
            }
        }
    }

    private fun setKeyboardModeForImmersive(enabled: Boolean) {
        val mode = if (enabled) {
            WindowManager.LayoutParams.SOFT_INPUT_ADJUST_NOTHING
        } else {
            WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE
        }
        window.setSoftInputMode(mode)
        if (!enabled) {
            resetContentRootImeInsetsAdjustment()
        }
    }

    private fun installImeInsetsHandling() {
        if (!this::contentRoot.isInitialized) {
            return
        }
        ViewCompat.setOnApplyWindowInsetsListener(contentRoot) { _, insets ->
            applyImeInsetsToWebView(insets)
            insets
        }
        contentRoot.post {
            ViewCompat.requestApplyInsets(contentRoot)
        }
    }

    private fun resetContentRootImeInsetsAdjustment() {
        if (!this::contentRoot.isInitialized) {
            return
        }
        lastAppliedImeOverlapBottom = 0
        contentRoot.setPadding(
            contentRootBasePaddingLeft,
            contentRootBasePaddingTop,
            contentRootBasePaddingRight,
            contentRootBasePaddingBottom,
        )
        contentRoot.requestLayout()
        if (this::webView.isInitialized) {
            webView.requestLayout()
        }
    }

    private fun applyImeInsetsToWebView(insets: WindowInsetsCompat) {
        if (!this::webView.isInitialized) {
            return
        }

        if (!immersiveModeEnabled) {
            if (lastAppliedImeOverlapBottom != 0) {
                resetContentRootImeInsetsAdjustment()
            }
            return
        }

        val imeVisible = insets.isVisible(WindowInsetsCompat.Type.ime())
        val imeBottom = insets.getInsets(WindowInsetsCompat.Type.ime()).bottom
        val navBottom = insets.getInsets(WindowInsetsCompat.Type.navigationBars()).bottom
        val imeOverlapBottom = if (imeVisible) {
            val overlap = (imeBottom - navBottom).coerceAtLeast(0)
            if (overlap == 0 && imeBottom > 0) imeBottom else overlap
        } else {
            0
        }

        if (imeOverlapBottom == lastAppliedImeOverlapBottom) {
            return
        }

        lastAppliedImeOverlapBottom = imeOverlapBottom
        contentRoot.setPadding(
            contentRootBasePaddingLeft,
            contentRootBasePaddingTop,
            contentRootBasePaddingRight,
            contentRootBasePaddingBottom + imeOverlapBottom,
        )
        contentRoot.requestLayout()
        webView.requestLayout()
    }

    private fun installBlobDownloadBridge() {
        val script = """
            (function () {
              if (window.__lukerAndroidDownloadBridgeInstalled) return;
              window.__lukerAndroidDownloadBridgeInstalled = true;
              if (!window.LukerAndroid || typeof window.LukerAndroid.saveFileFromDataUrl !== 'function') return;

              const topLukerAndroid = window.LukerAndroid;

              const applyToWindow = (win) => {
                try {
                  if (!win || win.__lukerAndroidDownloadBridgeApplied) return;
                  win.__lukerAndroidDownloadBridgeApplied = true;
                } catch (_) {
                  return;
                }

                let HTMLAnchorElementProto, URLObj, FileReaderCtor, fetchFn;
                try {
                  HTMLAnchorElementProto = win.HTMLAnchorElement && win.HTMLAnchorElement.prototype;
                  URLObj = win.URL;
                  FileReaderCtor = win.FileReader;
                  fetchFn = win.fetch ? win.fetch.bind(win) : null;
                  if (!HTMLAnchorElementProto || !URLObj || !FileReaderCtor || !fetchFn) return;
                } catch (_) {
                  return;
                }

                const pendingBlobRevocations = new Map();

                const toDataUrl = (blob) => new Promise((resolve, reject) => {
                  const reader = new FileReaderCtor();
                  reader.onload = () => resolve(String(reader.result || ''));
                  reader.onerror = reject;
                  reader.readAsDataURL(blob);
                });

                const handoffDownload = async (anchor) => {
                  try {
                    const href = String(anchor.href || '');
                    if (!href.startsWith('blob:') && !href.startsWith('data:')) return false;
                    const fileName = anchor.getAttribute('download') || 'download';
                    let dataUrl = href;
                    let mime = anchor.type || 'application/octet-stream';

                    if (href.startsWith('blob:')) {
                      const response = await fetchFn(href);
                      const blob = await response.blob();
                      mime = blob.type || mime;
                      dataUrl = await toDataUrl(blob);
                    }

                    topLukerAndroid.saveFileFromDataUrl(dataUrl, fileName, mime);
                    return true;
                  } catch (error) {
                    try { console.error('[LukerAndroid] blob download handoff failed', error); } catch (_) {}
                    return false;
                  }
                };

                const originalClick = HTMLAnchorElementProto.click;
                const originalRevokeObjectURL = URLObj.revokeObjectURL.bind(URLObj);

                HTMLAnchorElementProto.click = function () {
                  if (this && typeof this.hasAttribute === 'function' && this.hasAttribute('download')) {
                    const href = String(this.href || '');
                    if (href.startsWith('blob:') || href.startsWith('data:')) {
                      const pendingHandoff = Promise.resolve(handoffDownload(this))
                        .finally(() => pendingBlobRevocations.delete(href));
                      if (href.startsWith('blob:')) {
                        pendingBlobRevocations.set(href, pendingHandoff);
                      }
                      return;
                    }
                  }
                  return originalClick.call(this);
                };

                URLObj.revokeObjectURL = function (url) {
                  const href = String(url || '');
                  const pendingHandoff = pendingBlobRevocations.get(href);
                  if (pendingHandoff) {
                    pendingHandoff.finally(() => originalRevokeObjectURL(href));
                    return;
                  }
                  return originalRevokeObjectURL(href);
                };
              };

              const observedIframes = new WeakSet();

              const applyToIframeContent = (iframe) => {
                try {
                  const childWin = iframe.contentWindow;
                  if (!childWin) return;
                  applyToWindow(childWin);
                } catch (_) {}
              };

              const tryApplyToIframe = (iframe) => {
                if (!iframe) return;
                applyToIframeContent(iframe);
                if (observedIframes.has(iframe)) return;
                try {
                  iframe.addEventListener('load', () => applyToIframeContent(iframe), false);
                  observedIframes.add(iframe);
                } catch (_) {}
              };

              const scanAllIframes = (root) => {
                try {
                  const iframes = root.querySelectorAll('iframe');
                  for (let i = 0; i < iframes.length; i++) {
                    tryApplyToIframe(iframes[i]);
                  }
                } catch (_) {}
              };

              applyToWindow(window);
              scanAllIframes(document);

              try {
                const observer = new MutationObserver((mutations) => {
                  for (const m of mutations) {
                    if (m.type === 'childList') {
                      for (const node of m.addedNodes) {
                        if (!node || node.nodeType !== 1) continue;
                        if (node.tagName === 'IFRAME') {
                          tryApplyToIframe(node);
                        } else if (typeof node.querySelectorAll === 'function') {
                          const inner = node.querySelectorAll('iframe');
                          for (let i = 0; i < inner.length; i++) {
                            tryApplyToIframe(inner[i]);
                          }
                        }
                      }
                    } else if (m.type === 'attributes' && m.target && m.target.tagName === 'IFRAME') {
                      tryApplyToIframe(m.target);
                    }
                  }
                });
                observer.observe(document.documentElement || document.body || document, {
                  childList: true,
                  subtree: true,
                  attributes: true,
                  attributeFilter: ['srcdoc', 'src'],
                });
              } catch (_) {}
            })();
        """.trimIndent()
        webView.evaluateJavascript(script, null)
    }

    private fun handleWebViewDownload(
        url: String?,
        userAgent: String?,
        contentDisposition: String?,
        mimeType: String?,
    ) {
        val resolvedUrl = resolveDownloadUrl(url) ?: return
        if (!isAppSameOrigin(resolvedUrl)) {
            enqueueDownload(url, userAgent, contentDisposition, mimeType)
            return
        }
        val fileName = sanitizeFileName(URLUtil.guessFileName(resolvedUrl, contentDisposition, mimeType))
        val resolvedMime = mimeType?.takeIf { it.isNotBlank() } ?: "application/octet-stream"
        val req = StreamRequest(
            id = UUID.randomUUID().toString(),
            url = resolvedUrl,
            method = "GET",
            headers = emptyMap(),
            body = null,
            fileName = fileName,
            mimeType = resolvedMime,
        )
        streamSaveQueue.enqueue(req)
    }

    private fun enqueueDownload(
        url: String?,
        userAgent: String?,
        contentDisposition: String?,
        mimeType: String?,
    ) {
        val resolvedUrl = resolveDownloadUrl(url) ?: return
        val parsedUri = runCatching { Uri.parse(resolvedUrl) }.getOrNull() ?: return
        val scheme = parsedUri.scheme?.lowercase()
        if (scheme != "http" && scheme != "https") {
            return
        }
        try {
            val fileName = URLUtil.guessFileName(resolvedUrl, contentDisposition, mimeType)
            val request = DownloadManager.Request(parsedUri).apply {
                setTitle(fileName)
                setMimeType(mimeType)
                setDescription(getString(R.string.download_queued))
                setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                if (!userAgent.isNullOrBlank()) {
                    addRequestHeader("User-Agent", userAgent)
                }
                val cookies = CookieManager.getInstance().getCookie(resolvedUrl)
                if (!cookies.isNullOrBlank()) {
                    addRequestHeader("Cookie", cookies)
                }
                setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, fileName)
            }
            val manager = getSystemService(DownloadManager::class.java)
            manager.enqueue(request)
            Toast.makeText(this, getString(R.string.download_started), Toast.LENGTH_SHORT).show()
        } catch (t: Throwable) {
            Log.e(tag, "Failed to enqueue download: $resolvedUrl", t)
            Toast.makeText(this, getString(R.string.download_failed), Toast.LENGTH_SHORT).show()
            runCatching { startActivity(Intent(Intent.ACTION_VIEW, parsedUri)) }
        }
    }

    private fun resolveDownloadUrl(rawUrl: String?): String? {
        val trimmedUrl = rawUrl?.trim().orEmpty()
        if (trimmedUrl.isEmpty()) {
            return null
        }

        val parsedUri = runCatching { Uri.parse(trimmedUrl) }.getOrNull() ?: return null
        val scheme = parsedUri.scheme?.lowercase()
        if (scheme == "http" || scheme == "https") {
            return parsedUri.toString()
        }
        if (scheme != null) {
            return null
        }

        val webUrl = if (this::webView.isInitialized) {
            webView.url?.takeIf {
                it.startsWith("http://", ignoreCase = true) || it.startsWith("https://", ignoreCase = true)
            }
        } else {
            null
        }
        val baseUrl = sequenceOf(
            webUrl,
            LukerEndpointConfig.load(applicationContext).resolveBaseUrlOrNull(),
        ).firstOrNull { !it.isNullOrBlank() } ?: return null

        val resolved = runCatching { java.net.URI(baseUrl).resolve(trimmedUrl).toString() }.getOrNull() ?: return null
        val resolvedScheme = runCatching { Uri.parse(resolved).scheme?.lowercase() }.getOrNull()
        return resolved.takeIf { resolvedScheme == "http" || resolvedScheme == "https" }
    }

    private fun requestSaveFile(bytes: ByteArray, fileName: String, mimeType: String) {
        if (pendingSaveBytes != null) {
            Toast.makeText(this, getString(R.string.download_in_progress), Toast.LENGTH_SHORT).show()
            return
        }
        pendingSaveBytes = bytes
        pendingSaveMimeType = mimeType
        pendingSaveFileName = fileName

        val intent = Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = mimeType.ifBlank { "application/octet-stream" }
            putExtra(Intent.EXTRA_TITLE, fileName)
        }
        try {
            saveFileLauncher.launch(intent)
        } catch (e: ActivityNotFoundException) {
            Log.e(tag, "No activity can handle file save intent", e)
            pendingSaveBytes = null
            pendingSaveMimeType = null
            pendingSaveFileName = null
            Toast.makeText(this, getString(R.string.download_failed), Toast.LENGTH_SHORT).show()
        }
    }

    private fun parseSaveFileFromUrlRequest(requestJson: String?): StreamRequest? {
        if (requestJson.isNullOrBlank()) return null
        val obj = runCatching { JSONObject(requestJson) }.getOrNull() ?: return null
        val url = obj.optString("url").trim()
        if (url.isEmpty()) return null
        val fileName = sanitizeFileName(obj.optString("fileName"))
        val mimeRaw = obj.optString("mimeType").trim()
        val mimeType = if (mimeRaw.isEmpty()) "application/octet-stream" else mimeRaw
        val method = obj.optString("method").trim().ifEmpty { "GET" }.uppercase(Locale.ROOT)
        if (method != "GET" && method != "POST") return null
        val headers = mutableMapOf<String, String>()
        obj.optJSONObject("headers")?.let { headersObj ->
            headersObj.keys().forEach { key ->
                val value = headersObj.optString(key)
                if (key.isNotBlank()) {
                    headers[key] = value
                }
            }
        }
        val body = obj.optString("body").takeIf { obj.has("body") && !obj.isNull("body") }
            ?.toByteArray(Charsets.UTF_8)
        return StreamRequest(
            id = UUID.randomUUID().toString(),
            url = url,
            method = method,
            headers = headers,
            body = body,
            fileName = fileName,
            mimeType = mimeType,
        )
    }

    private fun launchSafPickerFor(req: StreamRequest) {
        val intent = Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = req.mimeType.ifBlank { "application/octet-stream" }
            putExtra(Intent.EXTRA_TITLE, req.fileName)
        }
        saveFileStreamLauncher.launch(intent)
    }

    private fun performStreamDownload(req: StreamRequest, targetUri: Uri) {
        var connection: HttpURLConnection? = null
        try {
            val localFile = req.localFile
            if (localFile != null) {
                performLocalFileDownload(req, localFile, targetUri)
                return
            }

            val resolvedUrl = req.url
            if (resolvedUrl == null) {
                showStreamDownloadFailure(req.fileName, "no url and no local file")
                return
            }

            connection = (URL(resolvedUrl).openConnection() as HttpURLConnection).apply {
                connectTimeout = 15000
                readTimeout = 0
                requestMethod = req.method
                instanceFollowRedirects = false
            }

            val cookieFromCaller = req.headers.keys.any { it.equals("Cookie", ignoreCase = true) }
            for ((key, value) in req.headers) {
                connection.setRequestProperty(key, value)
            }
            if (!cookieFromCaller) {
                val cookies = CookieManager.getInstance().getCookie(resolvedUrl)
                if (!cookies.isNullOrBlank()) {
                    connection.setRequestProperty("Cookie", cookies)
                }
            }
            if (req.headers.keys.none { it.equals("User-Agent", ignoreCase = true) }) {
                runCatching { connection.setRequestProperty("User-Agent", cachedUserAgent) }
            }
            // Basic Auth fallback: web-side getRequestHeaders() has no access
            // to the credentials the user typed into the native WebView auth
            // dialog, so /api/... requests routed through this stream path
            // would 401 whenever basicAuthMode is enabled. Reuse the same
            // credentials the WebView already persisted for this host.
            if (req.headers.keys.none { it.equals("Authorization", ignoreCase = true) }) {
                val authHost = runCatching { URL(resolvedUrl).host }.getOrNull()
                if (!authHost.isNullOrBlank()) {
                    val creds = LukerHttpAuthStore.loadAnyForHost(applicationContext, authHost)
                    if (creds != null) {
                        val basicHeader = "Basic " + Base64.encodeToString(
                            "${creds.username}:${creds.password}".toByteArray(Charsets.UTF_8),
                            Base64.NO_WRAP,
                        )
                        connection.setRequestProperty("Authorization", basicHeader)
                    }
                }
            }

            if (req.method == "POST" && req.body != null) {
                connection.doOutput = true
                connection.setFixedLengthStreamingMode(req.body.size)
                connection.outputStream.use { it.write(req.body) }
            }

            connection.connect()
            val code = connection.responseCode
            if (code !in 200..299) {
                val errorBody = runCatching {
                    connection.errorStream?.use { it.readBytes().toString(Charsets.UTF_8) }
                }.getOrNull().orEmpty().take(200)
                Log.w(tag, "Stream download non-2xx (${code}) for ${req.fileName}: $errorBody")
                showStreamDownloadFailure(req.fileName, "HTTP $code${if (errorBody.isNotBlank()) ": $errorBody" else ""}")
                return
            }

            val totalLength = connection.contentLengthLong.let { if (it > 0) it else -1L }
            postStreamProgressNotification(req.fileName, 0L, totalLength)

            val outStream = contentResolver.openOutputStream(targetUri, "w")
            if (outStream == null) {
                Log.w(tag, "openOutputStream returned null for $targetUri")
                showStreamDownloadFailure(req.fileName, "saf open null")
                return
            }
            outStream.use { out ->
                BufferedInputStream(connection.inputStream, COPY_BUFFER_BYTES).use { input ->
                    copyWithProgress(input, out, totalLength) { done, total ->
                        postStreamProgressNotification(req.fileName, done, total)
                    }
                }
            }
            postStreamSuccessNotification(req.fileName, targetUri, req.mimeType)
            runOnUiThread {
                Toast.makeText(this, getString(R.string.download_saved, req.fileName), Toast.LENGTH_SHORT).show()
            }
        } catch (t: Throwable) {
            Log.e(tag, "Stream download failed for ${req.fileName}", t)
            val reason = "${t.javaClass.simpleName}: ${t.message ?: "no message"}"
            showStreamDownloadFailure(req.fileName, reason)
        } finally {
            runCatching { connection?.disconnect() }
            runOnUiThread { streamSaveQueue.onTransferFinished() }
        }
    }

    /**
     * Queues a capture artifact for delivery through the same SAF picker and
     * progress notifications as a stream download. There is no URL to check
     * for same-origin: the bytes are already local. Callable from any thread —
     * the picker must be launched on the UI thread.
     */
    private fun enqueueLocalFileRequest(
        file: File,
        fileName: String,
        mimeType: String,
        deleteOnSuccess: Boolean = true,
    ) {
        val req = StreamRequest(
            id = UUID.randomUUID().toString(),
            url = null,
            method = "GET",
            headers = emptyMap(),
            body = null,
            fileName = sanitizeFileName(fileName),
            mimeType = mimeType.ifBlank { "application/octet-stream" },
            localFile = file,
            deleteLocalFileOnSuccess = deleteOnSuccess,
        )
        runOnUiThread {
            streamSaveQueue.enqueue(req)
        }
    }

    /**
     * Copies an on-device artifact to the user's chosen location. When
     * [StreamRequest.deleteLocalFileOnSuccess] is true, the source file is
     * deleted only after the success notification, so a failed save leaves it
     * on disk rather than half-delivered.
     */
    private fun performLocalFileDownload(req: StreamRequest, file: File, targetUri: Uri) {
        if (!file.isFile) {
            showStreamDownloadFailure(req.fileName, "missing local file ${file.name}")
            return
        }
        val totalLength = file.length()
        postStreamProgressNotification(req.fileName, 0L, totalLength)
        val outStream = contentResolver.openOutputStream(targetUri, "w")
        if (outStream == null) {
            Log.w(tag, "openOutputStream returned null for $targetUri")
            showStreamDownloadFailure(req.fileName, "saf open null")
            return
        }
        try {
            outStream.use { out ->
                file.inputStream().use { input ->
                    copyWithProgress(input, out, totalLength) { done, total ->
                        postStreamProgressNotification(req.fileName, done, total)
                    }
                }
            }
            postStreamSuccessNotification(req.fileName, targetUri, req.mimeType)
            runOnUiThread {
                Toast.makeText(this, getString(R.string.download_saved, req.fileName), Toast.LENGTH_SHORT).show()
            }
            if (req.deleteLocalFileOnSuccess) {
                file.delete()
            }
        } catch (t: Throwable) {
            Log.e(tag, "Local file download failed for ${req.fileName}", t)
            val reason = "${t.javaClass.simpleName}: ${t.message ?: "no message"}"
            showStreamDownloadFailure(req.fileName, reason)
        }
    }

    private fun showStreamDownloadFailure(fileName: String, reason: String? = null) {
        postStreamFailureNotification(fileName, reason)
        runOnUiThread {
            val text = if (reason.isNullOrBlank()) {
                getString(R.string.download_failed)
            } else {
                getString(R.string.download_failed) + " (" + reason + ")"
            }
            Toast.makeText(this, text, Toast.LENGTH_LONG).show()
        }
    }

    private fun postStreamProgressNotification(fileName: String, bytesWritten: Long, totalLength: Long) {
        if (!hasPostNotificationsPermission()) return
        ensureMessageNotificationChannels()
        val builder = NotificationCompat.Builder(this, messageProgressNotificationChannelId)
            .setSmallIcon(R.drawable.ic_notification_runtime)
            .setContentTitle(fileName)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setOngoing(true)
            .setContentIntent(buildOpenAppPendingIntent())
        if (totalLength > 0L) {
            val pct = ((bytesWritten.toDouble() / totalLength.toDouble()) * 100.0).toInt().coerceIn(0, 100)
            builder.setContentText(getString(R.string.download_progress_with_total, formatBytes(bytesWritten), formatBytes(totalLength)))
            builder.setProgress(100, pct, false)
        } else {
            builder.setContentText(getString(R.string.download_progress_bytes_only, formatBytes(bytesWritten)))
            builder.setProgress(0, 0, true)
        }
        runCatching {
            NotificationManagerCompat.from(this).notify(streamDownloadNotificationId, builder.build())
        }.onFailure { Log.w(tag, "Failed to post stream progress notification", it) }
    }

    private fun postStreamSuccessNotification(fileName: String, targetUri: Uri, mimeType: String) {
        if (!hasPostNotificationsPermission()) return
        ensureMessageNotificationChannels()
        val openIntent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(targetUri, mimeType.ifBlank { "application/octet-stream" })
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        val openPending = PendingIntent.getActivity(
            this,
            streamDownloadNotificationId,
            openIntent,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val builder = NotificationCompat.Builder(this, messageProgressNotificationChannelId)
            .setSmallIcon(R.drawable.ic_notification_runtime)
            .setContentTitle(fileName)
            .setContentText(getString(R.string.download_saved, fileName))
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setOngoing(false)
            .setAutoCancel(true)
            .setContentIntent(openPending)
        runCatching {
            val nm = NotificationManagerCompat.from(this)
            nm.cancel(streamDownloadNotificationId)
            nm.notify(streamDownloadTerminalNotificationId, builder.build())
        }.onFailure { Log.w(tag, "Failed to post stream success notification", it) }
    }

    private fun postStreamFailureNotification(fileName: String, reason: String? = null) {
        if (!hasPostNotificationsPermission()) return
        ensureMessageNotificationChannels()
        val text = if (reason.isNullOrBlank()) {
            getString(R.string.download_failed)
        } else {
            getString(R.string.download_failed) + " (" + reason + ")"
        }
        val builder = NotificationCompat.Builder(this, messageProgressNotificationChannelId)
            .setSmallIcon(R.drawable.ic_notification_runtime)
            .setContentTitle(fileName)
            .setContentText(text)
            .setStyle(NotificationCompat.BigTextStyle().bigText(text))
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setOngoing(false)
            .setAutoCancel(true)
            .setContentIntent(buildOpenAppPendingIntent())
        runCatching {
            val nm = NotificationManagerCompat.from(this)
            nm.cancel(streamDownloadNotificationId)
            nm.notify(streamDownloadTerminalNotificationId, builder.build())
        }.onFailure { Log.w(tag, "Failed to post stream failure notification", it) }
    }

    private fun buildOpenAppPendingIntent(): PendingIntent {
        val intent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        return PendingIntent.getActivity(
            this,
            0,
            intent,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
    }

    private fun hasPostNotificationsPermission(): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return true
        return ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) ==
            PackageManager.PERMISSION_GRANTED
    }

    private fun enqueueStreamRequest(req: StreamRequest) {
        val resolvedUrl = resolveAppDownloadUrl(req.url)
        if (resolvedUrl == null || !isAppSameOrigin(resolvedUrl)) {
            Log.w(tag, "Rejecting stream download to non-app-origin URL: ${req.url}")
            showStreamDownloadFailure(req.fileName, "origin reject: ${req.url}")
            return
        }
        val resolved = req.copy(url = resolvedUrl)
        streamSaveQueue.enqueue(resolved)
    }

    private fun resolveAppDownloadUrl(rawUrl: String?): String? {
        val trimmedUrl = rawUrl?.trim().orEmpty()
        if (trimmedUrl.isEmpty()) {
            return null
        }

        val parsedUri = runCatching { Uri.parse(trimmedUrl) }.getOrNull() ?: return null
        val scheme = parsedUri.scheme?.lowercase()
        if (scheme == "http" || scheme == "https") {
            return parsedUri.toString()
        }
        if (scheme != null) {
            return null
        }

        val appBaseUrl = LukerEndpointConfig.load(applicationContext).resolveBaseUrlOrNull()
            ?.takeIf { it.isNotBlank() }
            ?: return null

        val resolved = runCatching { java.net.URI(appBaseUrl).resolve(trimmedUrl).toString() }.getOrNull() ?: return null
        val resolvedScheme = runCatching { Uri.parse(resolved).scheme?.lowercase() }.getOrNull()
        return resolved.takeIf { resolvedScheme == "http" || resolvedScheme == "https" }
    }

    private fun isAppSameOrigin(targetUrl: String?): Boolean {
        return LukerBridgePolicy.isUrlMatchingAppOrigin(targetUrl, resolveAppOrigin())
    }

    private fun formatBytes(bytes: Long): String {
        if (bytes < 1024) return "${bytes} B"
        val units = arrayOf("KB", "MB", "GB", "TB")
        var value = bytes.toDouble() / 1024.0
        var unitIndex = 0
        while (value >= 1024.0 && unitIndex < units.size - 1) {
            value /= 1024.0
            unitIndex++
        }
        return String.format(Locale.ROOT, "%.1f %s", value, units[unitIndex])
    }

    private fun registerApkDownloadReceiver() {
        if (apkDownloadReceiverRegistered) {
            return
        }
        val filter = IntentFilter(DownloadManager.ACTION_DOWNLOAD_COMPLETE)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            registerReceiver(apkDownloadReceiver, filter, RECEIVER_NOT_EXPORTED)
        } else {
            @Suppress("DEPRECATION")
            registerReceiver(apkDownloadReceiver, filter)
        }
        apkDownloadReceiverRegistered = true
    }

    private fun enqueueApkInstallDownload(url: String, suggestedName: String?) {
        if (!LukerApkUpdatePolicy.isAllowedInitialApkUrl(url)) {
            Log.w(tag, "Rejected APK update download from disallowed URL: $url")
            LukerDebugTrail.append("native", "apk-update-deny url=$url")
            Toast.makeText(this, getString(R.string.download_failed), Toast.LENGTH_SHORT).show()
            return
        }

        val parsedUri = runCatching { Uri.parse(url) }.getOrNull()
        if (parsedUri == null) {
            Toast.makeText(this, getString(R.string.download_failed), Toast.LENGTH_SHORT).show()
            return
        }

        if (pendingApkDownloadId != null) {
            Toast.makeText(this, getString(R.string.update_download_in_progress), Toast.LENGTH_SHORT).show()
            return
        }

        val baseName = sanitizeFileName(suggestedName, getString(R.string.update_default_apk_file_name))
        val fileName = if (baseName.lowercase(Locale.ROOT).endsWith(".apk")) baseName else "$baseName.apk"
        try {
            val request = DownloadManager.Request(parsedUri).apply {
                setTitle(fileName)
                setMimeType("application/vnd.android.package-archive")
                setDescription(getString(R.string.update_download_queued))
                setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, fileName)
            }
            val manager = getSystemService(DownloadManager::class.java)
            pendingApkDownloadId = manager.enqueue(request)
            Toast.makeText(this, getString(R.string.update_download_started), Toast.LENGTH_SHORT).show()
        } catch (t: Throwable) {
            pendingApkDownloadId = null
            Log.e(tag, "Failed to enqueue APK update download: $url", t)
            Toast.makeText(this, getString(R.string.download_failed), Toast.LENGTH_SHORT).show()
        }
    }

    private fun handleApkDownloadFinished(downloadId: Long) {
        try {
            val manager = getSystemService(DownloadManager::class.java)
            val query = DownloadManager.Query().setFilterById(downloadId)
            manager.query(query).use { cursor ->
                if (!cursor.moveToFirst()) {
                    Toast.makeText(this, getString(R.string.download_failed), Toast.LENGTH_SHORT).show()
                    return
                }

                val status = cursor.getInt(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_STATUS))
                if (status != DownloadManager.STATUS_SUCCESSFUL) {
                    Toast.makeText(this, getString(R.string.download_failed), Toast.LENGTH_SHORT).show()
                    return
                }
            }

            val apkUri = manager.getUriForDownloadedFile(downloadId)
            if (apkUri == null) {
                Toast.makeText(this, getString(R.string.download_failed), Toast.LENGTH_SHORT).show()
                return
            }

            val installIntent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(apkUri, "application/vnd.android.package-archive")
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }

            try {
                startActivity(installIntent)
                Toast.makeText(this, getString(R.string.update_install_prompt), Toast.LENGTH_SHORT).show()
            } catch (e: ActivityNotFoundException) {
                Log.e(tag, "No activity can handle APK install intent", e)
                Toast.makeText(this, getString(R.string.download_failed), Toast.LENGTH_SHORT).show()
            }
        } catch (t: Throwable) {
            Log.e(tag, "Failed to process completed APK download", t)
            Toast.makeText(this, getString(R.string.download_failed), Toast.LENGTH_SHORT).show()
        }
    }

    private fun parseDataUrl(dataUrl: String): Pair<String, ByteArray>? {
        if (!dataUrl.startsWith("data:", ignoreCase = true)) {
            return null
        }
        val separatorIndex = dataUrl.indexOf(',')
        if (separatorIndex <= 5) {
            return null
        }
        val metadata = dataUrl.substring(5, separatorIndex)
        val payload = dataUrl.substring(separatorIndex + 1)
        val mimeType = metadata.substringBefore(';').ifBlank { "application/octet-stream" }
        val bytes = try {
            if (metadata.contains(";base64", ignoreCase = true)) {
                Base64.decode(payload, Base64.DEFAULT)
            } else {
                Uri.decode(payload).toByteArray(Charsets.UTF_8)
            }
        } catch (t: Throwable) {
            Log.e(tag, "Failed to decode data URL payload", t)
            return null
        }
        return mimeType to bytes
    }

    private fun sanitizeFileName(
        input: String?,
        fallback: String = getString(R.string.download_default_file_name),
    ): String {
        if (input.isNullOrBlank()) {
            return fallback
        }
        return input.replace(Regex("[\\\\/:*?\"<>|\\u0000-\\u001F]"), "_").trim().ifBlank { fallback }
    }

    private fun buildHttpAuthKey(host: String, realm: String): Pair<String, String> {
        return host.trim().lowercase(Locale.ROOT) to realm.trim()
    }

    private fun showHttpAuthDialog(
        handler: HttpAuthHandler,
        host: String,
        realm: String,
        prefill: LukerHttpAuthStore.Credentials?,
    ) {
        if (isFinishing || isDestroyed) {
            handler.cancel()
            return
        }

        httpAuthDialog?.cancel()

        val padding = (20 * resources.displayMetrics.density).toInt()
        val container = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(padding, padding, padding, 0)
        }
        val descriptionView = TextView(this).apply {
            text = buildString {
                append(getString(R.string.http_auth_dialog_message))
                if (host.isNotBlank()) {
                    append("\n\n")
                    append(getString(R.string.http_auth_dialog_host, host))
                }
                if (realm.isNotBlank()) {
                    append('\n')
                    append(getString(R.string.http_auth_dialog_realm, realm))
                }
            }
        }
        val usernameInput = EditText(this).apply {
            hint = getString(R.string.http_auth_dialog_username_hint)
            inputType = InputType.TYPE_CLASS_TEXT
            setSingleLine(true)
            setAutofillHints(View.AUTOFILL_HINT_USERNAME)
            setText(prefill?.username.orEmpty())
            setSelection(text.length)
        }
        val passwordInput = EditText(this).apply {
            hint = getString(R.string.http_auth_dialog_password_hint)
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
            setSingleLine(true)
            setAutofillHints(View.AUTOFILL_HINT_PASSWORD)
            setText(prefill?.password.orEmpty())
            setSelection(text.length)
        }
        container.addView(descriptionView)
        container.addView(
            usernameInput,
            LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT,
            ).apply {
                topMargin = padding / 2
            },
        )
        container.addView(
            passwordInput,
            LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT,
            ).apply {
                topMargin = padding / 3
            },
        )

        val authKey = buildHttpAuthKey(host, realm)
        val dialog = AlertDialog.Builder(this)
            .setTitle(R.string.http_auth_dialog_title)
            .setView(container)
            .setPositiveButton(R.string.http_auth_dialog_login, null)
            .setNegativeButton(android.R.string.cancel, null)
            .create()

        dialog.setOnShowListener {
            dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener {
                val credentials = LukerHttpAuthStore.Credentials(
                    username = usernameInput.text?.toString().orEmpty(),
                    password = passwordInput.text?.toString().orEmpty(),
                )
                LukerHttpAuthStore.save(applicationContext, host, realm, credentials)
                recentHttpAuthAttempts[authKey] = credentials
                dialog.dismiss()
                handler.proceed(credentials.username, credentials.password)
            }
            dialog.getButton(AlertDialog.BUTTON_NEGATIVE).setOnClickListener {
                dialog.cancel()
            }
        }
        dialog.setOnCancelListener {
            handler.cancel()
        }
        dialog.setOnDismissListener {
            if (httpAuthDialog === dialog) {
                httpAuthDialog = null
            }
        }

        httpAuthDialog = dialog
        dialog.show()
    }

    private fun logConsoleMessage(message: ConsoleMessage?) {
        if (message == null) {
            return
        }
        val level = message.messageLevel()?.name ?: "LOG"
        val source = message.sourceId().orEmpty()
        val lineNo = message.lineNumber()
        val text = message.message().orEmpty()
        LukerDebugTrail.append(
            "webconsole",
            "$level $source:$lineNo $text",
        )
    }

    private fun resolveAppOrigin(): String =
        LukerExternalLinkPolicy.originOf(LukerEndpointConfig.load(applicationContext).resolveBaseUrlOrNull())

    private fun resolveCurrentCaptureOrigin(): String =
        resolveCaptureOrigin(
            currentWebViewUrl = currentWebViewUrl,
            configuredBaseUrl = LukerEndpointConfig.load(applicationContext).resolveBaseUrlOrNull(),
        )

    private fun openInSystemBrowser(url: String?) {
        if (url.isNullOrBlank()) {
            return
        }
        try {
            startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
        } catch (error: ActivityNotFoundException) {
            Log.e(tag, "No activity can open $url", error)
            Toast.makeText(this, getString(R.string.no_app_can_open_link), Toast.LENGTH_SHORT).show()
        }
    }

    /**
     * Builds the webview used by the floating window. [decideFirstNavigation]
     * is set only for the hidden webview that receives a new window request
     * without window features: that webview's first main frame navigation is
     * the only place where the request's URL is visible, so it is also the
     * only navigation the popup routes.
     */
    @SuppressLint("SetJavaScriptEnabled")
    private fun createPopupWebView(decideFirstNavigation: Boolean): WebView {
        val popup = WebView(this)
        popup.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            mediaPlaybackRequiresUserGesture = false
            setSupportMultipleWindows(false)
            useWideViewPort = true
            loadWithOverviewMode = true
            setSupportZoom(true)
            builtInZoomControls = true
            displayZoomControls = false
        }
        popup.webViewClient = object : WebViewClient() {
            private var awaitingFirstNavigation = decideFirstNavigation

            override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                if (!awaitingFirstNavigation || request == null || !request.isForMainFrame) {
                    return false
                }
                awaitingFirstNavigation = false
                val url = request.url?.toString()
                // WebResourceRequest exposes no HTTP method, so a form post that opens a new window is not visible here.
                if (!request.isRedirect &&
                    LukerExternalLinkPolicy.routeNewWindow(
                        url,
                        hasWindowFeatures = false,
                        appOrigin = resolveAppOrigin(),
                        openExternally = LukerExternalLinkSettings.openExternally,
                    ) == LinkRoute.SYSTEM_BROWSER
                ) {
                    openInSystemBrowser(url)
                    discardPopupWebView(view)
                    return true
                }
                if (view != null) {
                    showPopupWindow(view)
                }
                return false
            }

            override fun onPageStarted(view: WebView?, url: String?, favicon: Bitmap?) {
                updatePopupUrl(url)
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                updatePopupUrl(url)
            }

            override fun onRenderProcessGone(view: WebView?, detail: RenderProcessGoneDetail?): Boolean {
                val crashed = detail?.didCrash() ?: false
                val url = runCatching { view?.url }.getOrNull()
                Log.w(tag, "Popup WebView render process gone (didCrash=$crashed, url=$url)")
                LukerDebugTrail.append("native", "popup renderProcessGone didCrash=$crashed url=$url")
                if (view != null && view === popupWebView && popupDialog != null) {
                    // The dialog's dismiss listener removes and destroys the
                    // webview, so this path must not destroy it a second time.
                    (view.parent as? ViewGroup)?.removeView(view)
                    popupDialog?.dismiss()
                } else {
                    discardPopupWebView(view)
                }
                return true
            }
        }
        popup.webChromeClient = object : WebChromeClient() {
            override fun onConsoleMessage(message: ConsoleMessage?): Boolean {
                logConsoleMessage(message)
                return super.onConsoleMessage(message)
            }

            override fun onCloseWindow(window: WebView?) {
                dismissPopupWindow(window)
            }
        }
        return popup
    }

    /**
     * Shows the floating window. [existingWebView] is the hidden webview of a
     * new window request without window features; without one the window
     * creates its own. The dialog is shown before [onReady] so a
     * `WebView.WebViewTransport` is only populated once the popup is part of
     * the view system.
     */
    private fun showPopupWindow(
        existingWebView: WebView? = null,
        onReady: (WebView) -> Unit = {},
    ) {
        closePopupWindow()

        val popup = existingWebView ?: createPopupWebView(decideFirstNavigation = false)
        if (pendingPopupWebView === popup) {
            pendingPopupWebView = null
        }

        val density = resources.displayMetrics.density
        val padding = (12 * density).toInt()

        val header = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(padding, 0, padding, 0)
        }
        val urlView = TextView(this).apply {
            setSingleLine(true)
            ellipsize = TextUtils.TruncateAt.END
            textSize = 12f
            setTextColor(Color.parseColor("#C7CBD6"))
            text = popup.url.orEmpty()
        }
        val closeButton = Button(this).apply {
            text = "×"
            textSize = 18f
            minWidth = 0
            minimumWidth = 0
            setPadding(padding, 0, padding, 0)
            setTextColor(Color.parseColor("#F2F3F7"))
            setBackgroundColor(Color.TRANSPARENT)
            setOnClickListener { popupDialog?.dismiss() }
        }
        header.addView(
            urlView,
            LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.MATCH_PARENT, 1f),
        )
        header.addView(
            closeButton,
            LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.MATCH_PARENT),
        )

        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            background = GradientDrawable().apply {
                cornerRadius = 12 * density
                setColor(Color.parseColor("#1E1F24"))
            }
        }
        root.addView(
            header,
            LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, (44 * density).toInt()),
        )
        root.addView(
            popup,
            LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f),
        )

        val dialog = Dialog(this)
        dialog.requestWindowFeature(Window.FEATURE_NO_TITLE)
        dialog.setContentView(root)
        dialog.window?.apply {
            setBackgroundDrawable(ColorDrawable(Color.TRANSPARENT))
            setDimAmount(0.58f)
            setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE)
            setGravity(Gravity.CENTER)
            val metrics = resources.displayMetrics
            setLayout(
                (metrics.widthPixels * 0.85f).toInt(),
                (metrics.heightPixels * 0.75f).toInt(),
            )
        }
        dialog.setOnDismissListener {
            if (popupDialog === dialog) {
                popupDialog = null
                popupWebView = null
                popupUrlText = null
            }
            (popup.parent as? ViewGroup)?.removeView(popup)
            popup.destroy()
        }

        popupDialog = dialog
        popupWebView = popup
        popupUrlText = urlView
        dialog.show()
        onReady(popup)
    }

    private fun closePopupWindow() {
        popupDialog?.dismiss()
    }

    private fun dismissPopupWindow(window: WebView?) {
        val popup = popupWebView
        if (popup == null || window == null || window !== popup) {
            return
        }
        popupDialog?.dismiss()
    }

    private fun discardPopupWebView(window: WebView?) {
        if (window == null) {
            return
        }
        if (pendingPopupWebView === window) {
            pendingPopupWebView = null
        }
        (window.parent as? ViewGroup)?.removeView(window)
        window.destroy()
    }

    private fun updatePopupUrl(url: String?) {
        popupUrlText?.text = url.orEmpty()
    }

    private fun dispatchDataDirectoryResult(
        restarting: Boolean,
        canceled: Boolean,
        error: String?,
    ) {
        if (!this::webView.isInitialized || isDestroyed) {
            return
        }
        val script = buildDataDirectoryResultScript(
            restarting = restarting,
            canceled = canceled,
            error = error,
        )
        webView.post {
            if (!isDestroyed && this::webView.isInitialized) {
                webView.evaluateJavascript(script, null)
            }
        }
    }

    private fun startPendingDataLocationCleanup() {
        val location = LukerDataLocation.resolveLocation(applicationContext)
        if (location.state?.pendingDeleteFrom == null) {
            return
        }
        Thread({
            try {
                LukerDataLocationBootGate.finishPendingCleanupSynchronized(applicationContext)
            } catch (t: Throwable) {
                Log.e(tag, "Failed to clean up previous data directory", t)
            }
        }, "luker-data-cleanup").apply {
            isDaemon = true
        }.start()
    }

    private fun bootstrapConfiguredEndpoint() {
        if (isFinishing || isDestroyed) {
            return
        }
        closePopupWindow()
        pendingPopupWebView?.let { discardPopupWebView(it) }
        endpointFailureDialog?.dismiss()
        endpointFailureDialog = null
        endpointFailureDialogUrl = null
        endpointFailureDialogShown = false
        pendingEndpointFailureUrl = null
        val selection = LukerEndpointConfig.load(applicationContext)
        val bootstrapToken = bootstrapSequence.incrementAndGet()
        runtimeFailureDialogShown = false

        if (selection.needsEndpointSetup) {
            if (this::dataLocationCoordinator.isInitialized) {
                dataLocationCoordinator.dismissDialogs()
                dataLocationCoordinator.hideAllOverlays()
            }
            updateCurrentMainFrameUrl(null)
            revokePrivilegedBridge()
            clearMessageProgressNotificationInternal()
            backgroundKeepAliveEnabled = false
            generationActive = false
            localGenerationServiceElevated = false
            forcedWebViewVisibleActive = false
            cancelForceWebViewVisibleCallbacks()
            syncWebViewRendererPriority()
            LukerRuntimeForegroundService.stop(applicationContext)
            LukerEndpointStatusNotification.clear(applicationContext)
            LukerCdpCollector.updateAllowedOrigin("")
            window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            webView.stopLoading()
            webView.loadUrl("about:blank")
            webView.clearHistory()
            loadingOverlay.visibility = View.VISIBLE
            loadingProgress.visibility = View.GONE
            loadingText.setText(R.string.endpoint_lite_setup_message)
            configureEndpointButton.visibility = View.VISIBLE
            return
        }

        updateCurrentMainFrameUrl(null)
        revokePrivilegedBridge()
        LukerCdpCollector.updateAllowedOrigin(resolveAppOrigin())
        loadingOverlay.visibility = View.VISIBLE
        loadingProgress.visibility = View.VISIBLE
        configureEndpointButton.visibility = View.GONE
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)

        if (!selection.usesDefaultLocalRuntime) {
            if (this::dataLocationCoordinator.isInitialized) {
                dataLocationCoordinator.dismissDialogs()
                dataLocationCoordinator.hideAllOverlays()
            }
            val baseUrl = selection.resolveBaseUrlOrNull() ?: return
            syncPrivilegedBridgeRegistration(resolveAppOrigin())
            syncKeepAliveService(selection)
            loadingText.text = getString(R.string.loading_custom_endpoint, baseUrl)
            webView.stopLoading()
            webView.loadUrl(baseUrl)
            return
        }

        LukerEndpointStatusNotification.clear(applicationContext)

        if (BuildConfig.IS_LITE) {
            if (this::dataLocationCoordinator.isInitialized) {
                dataLocationCoordinator.dismissDialogs()
                dataLocationCoordinator.hideAllOverlays()
            }
            return
        }

        if (dataLocationCoordinator.holdBootIfAwaitingRestoredResult()) {
            return
        }

        val bootAction = LukerDataLocationBootGate.evaluateBootAction(applicationContext, selection)
        dataLocationCoordinator.executeBootAction(bootAction, bootstrapToken)
    }

    private fun proceedToLocalBoot(activeDataRoot: File, bootstrapToken: Int) {
        if (!isBootstrapCurrent(bootstrapToken)) {
            return
        }
        loadingOverlay.visibility = View.VISIBLE
        loadingProgress.visibility = View.VISIBLE
        configureEndpointButton.visibility = View.GONE
        loadingText.setText(R.string.loading_runtime)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)

        val defaultDataRoot = LukerDataLocation.defaultDataRoot(applicationContext)
        runCatching {
            LukerDataLocation.ensureNoMediaFile(activeDataRoot, defaultDataRoot)
        }.onFailure { t ->
            Log.w(tag, "Failed to ensure .nomedia in ${activeDataRoot.absolutePath}", t)
        }

        val watchdogResult = LukerBootWatchdog.detectAndArm(
            applicationContext,
            activeDataRoot,
        )
        if (watchdogResult.tripped) {
            Log.w(
                tag,
                "Boot watchdog tripped (streak=${watchdogResult.failedStreak}, sentinel=${watchdogResult.sentinelPath}). " +
                    "Safe mode will be applied on this launch.",
            )
            runOnUiThread {
                if (isBootstrapCurrent(bootstrapToken) && !isFinishing && !isDestroyed) {
                    Toast.makeText(
                        this,
                        getString(R.string.safe_mode_tripped_toast),
                        Toast.LENGTH_LONG,
                    ).show()
                }
            }
        }

        Thread {
            try {
                if (!isBootstrapCurrent(bootstrapToken)) {
                    return@Thread
                }
                var lastDisplayedPercent = -1
                val result = LukerRuntimeManager.startIfNeeded(
                    applicationContext,
                    resolvedDataRoot = activeDataRoot,
                ) { processed, total ->
                    if (total <= 0L) return@startIfNeeded
                    val percent = ((processed * 100L) / total).toInt().coerceIn(0, 100)
                    if (percent == lastDisplayedPercent) return@startIfNeeded
                    lastDisplayedPercent = percent
                    runOnUiThread {
                        if (isBootstrapCurrent(bootstrapToken) && !isFinishing && !isDestroyed) {
                            loadingText.text = getString(R.string.loading_runtime_progress, percent)
                        }
                    }
                }
                if (!result.ok) {
                    if (!isBootstrapCurrent(bootstrapToken)) {
                        return@Thread
                    }
                    val detail = result.error?.trim()?.takeIf { it.isNotEmpty() }
                    val diagnostics = collectRuntimeDiagnosticsSafe()
                    val fallbackReason = getString(R.string.runtime_failure_reason_unknown)
                    Log.e(tag, "Runtime start failed: ${detail ?: fallbackReason}\n$diagnostics")
                    reportRuntimeFailure(detail ?: fallbackReason, diagnostics)
                    return@Thread
                }
                if (!isBootstrapCurrent(bootstrapToken)) {
                    return@Thread
                }
                LukerRuntimeForegroundService.start(applicationContext)

                runOnUiThread {
                    if (isBootstrapCurrent(bootstrapToken)) {
                        loadingText.setText(R.string.loading_webview)
                    }
                }
                waitUntilServerReady(SERVER_READY_TOTAL_BUDGET_MS, SERVER_READY_POLL_DELAY_MS, bootstrapToken)
            } catch (t: Throwable) {
                if (!isBootstrapCurrent(bootstrapToken)) {
                    return@Thread
                }
                Log.e(tag, "bootstrapRuntime crashed", t)
                val diagnostics = collectRuntimeDiagnosticsSafe()
                reportRuntimeFailure(
                    t.message ?: getString(R.string.runtime_failure_reason_unknown_error),
                    diagnostics,
                    t,
                )
            }
        }.start()
    }

    private fun waitUntilServerReady(totalBudgetMs: Long, delayMs: Long, bootstrapToken: Int) {
        val deadline = System.currentTimeMillis() + totalBudgetMs
        while (isBootstrapCurrent(bootstrapToken)) {
            if (LukerRuntimeManager.isServerReady()) {
                LukerBootWatchdog.markBootSucceeded(applicationContext)
                startPendingDataLocationCleanup()
                runOnUiThread {
                    if (isBootstrapCurrent(bootstrapToken)) {
                        val appOrigin = resolveAppOrigin()
                        LukerCdpCollector.updateAllowedOrigin(appOrigin)
                        syncPrivilegedBridgeRegistration(appOrigin)
                        webView.loadUrl(LukerRuntimeManager.SERVER_URL)
                    }
                }
                return
            }

            if (!LukerRuntimeManager.isNodeRunningSafe()) {
                val diagnostics = LukerRuntimeManager.collectDiagnostics(applicationContext)
                Log.e(tag, "Node runtime stopped before server became ready.\n$diagnostics")
                reportRuntimeFailure(getString(R.string.runtime_failure_reason_node_exited), diagnostics)
                return
            }

            if (System.currentTimeMillis() >= deadline) {
                val diagnostics = LukerRuntimeManager.collectDiagnostics(applicationContext)
                Log.e(tag, "Server readiness timed out.\n$diagnostics")
                reportRuntimeFailure(getString(R.string.loading_failed_timeout), diagnostics)
                return
            }

            Thread.sleep(delayMs)
        }
    }

    private fun isBootstrapCurrent(bootstrapToken: Int): Boolean {
        return bootstrapSequence.get() == bootstrapToken && !isDestroyed && !isFinishing
    }

    private fun maybePromptForCustomEndpointOnLaunch(savedInstanceState: Bundle?, launchAction: String?) {
        if (savedInstanceState != null || launchAction == ACTION_OPEN_ENDPOINT_SETTINGS) {
            return
        }
        val selection = LukerEndpointConfig.load(applicationContext)
        if (selection.needsEndpointSetup) {
            window.decorView.post { showEndpointDialog() }
        }
    }

    private fun handleLaunchIntent(intent: Intent?) {
        when (intent?.action) {
            ACTION_OPEN_ENDPOINT_SETTINGS -> {
                intent.action = null
                window.decorView.post { showEndpointDialog() }
            }
            ACTION_RELOAD_WEBVIEW -> {
                intent.action = null
                if (LukerEndpointConfig.load(applicationContext).needsEndpointSetup) {
                    bootstrapConfiguredEndpoint()
                    return
                }
                if (this::webView.isInitialized) {
                    webView.reload()
                }
            }
        }
    }

    private fun showEndpointDialog() {
        if (isFinishing || isDestroyed) {
            return
        }
        endpointDialog?.takeIf { it.isShowing }?.let { return }

        val selection = LukerEndpointConfig.load(applicationContext)
        val padding = (20 * resources.displayMetrics.density).toInt()
        val container = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(padding, padding, padding, 0)
        }
        val descriptionView = TextView(this).apply {
            text = buildString {
                append(
                    when {
                        selection.hasConfiguredEndpoint ->
                            getString(R.string.endpoint_dialog_current_custom, selection.resolveBaseUrl())
                        selection.isLite ->
                            getString(R.string.endpoint_lite_dialog_current_unconfigured)
                        else ->
                            getString(R.string.endpoint_dialog_current_default)
                    },
                )
                append("\n\n")
                append(
                    getString(
                        if (selection.isLite) {
                            R.string.endpoint_lite_dialog_message
                        } else {
                            R.string.endpoint_dialog_message
                        },
                    ),
                )
            }
        }
        val inputView = EditText(this).apply {
            hint = getString(R.string.endpoint_dialog_hint)
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
            setSingleLine(true)
            setText(selection.customBaseUrl.orEmpty())
            setSelection(text.length)
        }
        container.addView(descriptionView)
        container.addView(
            inputView,
            LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT,
            ),
        )

        val builder = AlertDialog.Builder(this)
            .setTitle(
                if (selection.isLite) {
                    R.string.endpoint_lite_dialog_title
                } else {
                    R.string.endpoint_dialog_title
                },
            )
            .setView(container)
            .setPositiveButton(R.string.endpoint_dialog_save, null)
            .setNegativeButton(R.string.endpoint_dialog_continue, null)

        if (!selection.isLite || selection.hasConfiguredEndpoint) {
            builder.setNeutralButton(
                if (selection.isLite) {
                    R.string.endpoint_lite_dialog_clear
                } else {
                    R.string.endpoint_dialog_reset_default
                },
                null,
            )
        }

        val dialog = builder.create()

        dialog.setOnShowListener {
            dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener {
                val normalizedEndpoint = LukerEndpointConfig.normalizeCustomBaseUrl(inputView.text?.toString())
                if (normalizedEndpoint == null) {
                    inputView.error = getString(R.string.endpoint_invalid_url)
                    return@setOnClickListener
                }
                LukerEndpointConfig.saveCustom(applicationContext, normalizedEndpoint)
                clearMessageProgressNotificationInternal()
                backgroundKeepAliveEnabled = false
                generationActive = false
                localGenerationServiceElevated = false
                releaseForcedWebViewVisibleIfStopped()
                syncWebViewRendererPriority()
                Toast.makeText(
                    this,
                    getString(R.string.endpoint_saved, normalizedEndpoint),
                    Toast.LENGTH_SHORT,
                ).show()
                pendingEndpointFailureUrl = null
                dialog.dismiss()
                bootstrapConfiguredEndpoint()
            }
            dialog.getButton(AlertDialog.BUTTON_NEUTRAL)?.setOnClickListener {
                if (selection.isLite) {
                    LukerEndpointConfig.clear(applicationContext)
                    clearMessageProgressNotificationInternal()
                    backgroundKeepAliveEnabled = false
                    generationActive = false
                    localGenerationServiceElevated = false
                    releaseForcedWebViewVisibleIfStopped()
                    syncWebViewRendererPriority()
                    Toast.makeText(
                        this,
                        getString(R.string.endpoint_lite_cleared),
                        Toast.LENGTH_SHORT,
                    ).show()
                } else {
                    LukerEndpointConfig.resetToDefault(applicationContext)
                    clearMessageProgressNotificationInternal()
                    backgroundKeepAliveEnabled = false
                    generationActive = false
                    localGenerationServiceElevated = false
                    releaseForcedWebViewVisibleIfStopped()
                    syncWebViewRendererPriority()
                    LukerRuntimeForegroundService.stop(applicationContext)
                    LukerEndpointStatusNotification.clear(applicationContext)
                    Toast.makeText(
                        this,
                        getString(R.string.endpoint_reset_default_done),
                        Toast.LENGTH_SHORT,
                    ).show()
                }
                pendingEndpointFailureUrl = null
                dialog.dismiss()
                bootstrapConfiguredEndpoint()
            }
        }
        dialog.setOnDismissListener {
            if (endpointDialog === dialog) {
                endpointDialog = null
            }
            val pendingFailureUrl = pendingEndpointFailureUrl
            pendingEndpointFailureUrl = null
            if (pendingFailureUrl != null && !isFinishing && !isDestroyed) {
                window.decorView.post { maybeShowEndpointFailure(pendingFailureUrl) }
            }
        }

        endpointDialog = dialog
        dialog.show()
    }

    private fun maybeShowEndpointFailure(url: String?) {
        val failedUrl = url?.trim().orEmpty()
        if (failedUrl.isEmpty()) {
            return
        }
        if (isFinishing || isDestroyed) {
            return
        }
        val selection = LukerEndpointConfig.load(applicationContext)
        if (!selection.hasConfiguredEndpoint) {
            return
        }
        if (endpointDialog?.isShowing == true) {
            pendingEndpointFailureUrl = failedUrl
            return
        }
        if (endpointFailureDialog?.isShowing == true || endpointFailureDialogShown) {
            return
        }
        val dialog = AlertDialog.Builder(this)
            .setTitle(R.string.endpoint_failure_title)
            .setMessage(getString(R.string.endpoint_failure_message, failedUrl))
            .setPositiveButton(R.string.endpoint_failure_switch) { _, _ ->
                endpointFailureDialogShown = false
                showEndpointDialog()
            }
            .setNeutralButton(R.string.endpoint_failure_retry) { _, _ ->
                if (this::webView.isInitialized) {
                    webView.reload()
                }
            }
            .setNegativeButton(R.string.endpoint_failure_cancel, null)
            .create()
        // WebView reports a main-frame HTTP error before onPageStarted for the
        // same navigation, so the onPageStarted reset cannot re-arm the dialog
        // for a retry. Dismissing the dialog ends the navigation's failure
        // report, which is what lets the next attempt show a dialog again.
        dialog.setOnShowListener { endpointFailureDialogShown = true }
        dialog.setOnDismissListener {
            endpointFailureDialogShown = false
            if (endpointFailureDialog === dialog) {
                endpointFailureDialog = null
                endpointFailureDialogUrl = null
            }
        }
        endpointFailureDialog = dialog
        endpointFailureDialogUrl = failedUrl
        dialog.show()
    }

    private fun collectRuntimeDiagnosticsSafe(): String {
        return runCatching { LukerRuntimeManager.collectDiagnostics(applicationContext) }
            .getOrElse { t -> "diagnostics_unavailable: ${t.message ?: t.javaClass.simpleName}" }
    }

    private fun reportRuntimeFailure(
        reason: String,
        diagnostics: String,
        throwable: Throwable? = null,
    ) {
        val safeReason = reason.trim().ifEmpty { getString(R.string.runtime_failure_reason_unknown_error) }
        val report = buildRuntimeFailureReport(safeReason, diagnostics, throwable)
        val reportFile = runCatching { persistRuntimeReport(report) }.getOrNull()

        runOnUiThread {
            window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            loadingText.text = getString(R.string.loading_failed_with_reason, safeReason)
            if (runtimeFailureDialogShown) {
                return@runOnUiThread
            }
            runtimeFailureDialogShown = true
            showRuntimeFailureDialog(report, reportFile)
        }
    }

    private fun buildRuntimeFailureReport(
        reason: String,
        diagnostics: String,
        throwable: Throwable?,
    ): String {
        val throwableText = throwable?.let {
            val writer = StringWriter()
            PrintWriter(writer).use { printer ->
                throwable.printStackTrace(printer)
            }
            writer.toString().trim()
        }

        return buildString {
            val selection = LukerEndpointConfig.load(applicationContext)
            append("flavor=").append(if (BuildConfig.IS_LITE) "lite" else "full").append('\n')
            append("reason=").append(reason).append('\n')
            append("server=").append(selection.resolveBaseUrlOrNull() ?: "<unconfigured>").append('\n')
            append("device=").append(android.os.Build.MANUFACTURER)
                .append(' ')
                .append(android.os.Build.MODEL)
                .append('\n')
            append("android=").append(android.os.Build.VERSION.RELEASE)
                .append(" (sdk=").append(android.os.Build.VERSION.SDK_INT).append(")\n")
            append("package=").append(packageName).append('\n')
            append("timestamp=").append(System.currentTimeMillis()).append('\n')
            if (!throwableText.isNullOrEmpty()) {
                append("\nstacktrace:\n").append(throwableText).append('\n')
            }
            append("\ndiagnostics:\n").append(diagnostics.trim())
        }
    }

    private fun persistRuntimeReport(report: String): File {
        val file = File(filesDir, runtimeReportFileName)
        file.writeText(report, Charsets.UTF_8)
        return file
    }

    private fun showRuntimeFailureDialog(report: String, reportFile: File?) {
        val fullReportFile = resolveReportFile(report, reportFile)
        showReportDialog(
            titleRes = R.string.runtime_error_dialog_title,
            introRes = R.string.runtime_error_dialog_intro,
            shareSubjectRes = R.string.runtime_error_share_subject,
            summary = buildCrashSummary(report),
            fullReportFile = fullReportFile,
        )
    }

    private fun showWebViewCrashDialog(report: String, reportFile: File?) {
        val fullReportFile = resolveReportFile(report, reportFile)
        showReportDialog(
            titleRes = R.string.webview_crash_dialog_title,
            introRes = R.string.webview_crash_dialog_intro,
            shareSubjectRes = R.string.webview_crash_share_subject,
            summary = buildCrashSummary(report),
            fullReportFile = fullReportFile,
            onDismiss = {
                if (!isFinishing && !isDestroyed) {
                    recreate()
                }
            },
        )
    }

    private fun showReportDialog(
        titleRes: Int,
        introRes: Int,
        shareSubjectRes: Int,
        summary: String,
        fullReportFile: File?,
        onDismiss: (() -> Unit)? = null,
    ) {
        val message = buildString {
            append(getString(introRes))
            append("\n\n")
            append(summary)
            if (fullReportFile != null) {
                append('\n').append(getString(R.string.runtime_error_report_saved, fullReportFile.absolutePath))
            }
            if (!LukerAndroidDebugConfig.isEnabled(applicationContext)) {
                append(getString(R.string.crash_dialog_debug_hint))
            }
        }

        val dialog = AlertDialog.Builder(this)
            .setTitle(titleRes)
            .setMessage(message)
            .setPositiveButton(R.string.diagnostics_export_bundle, null)
            .setNegativeButton(R.string.crash_dialog_close, null)
            .setOnDismissListener { onDismiss?.invoke() }
            .setCancelable(false)
            .create()
        dialog.setOnShowListener {
            val exportButton = dialog.getButton(AlertDialog.BUTTON_POSITIVE)
            exportButton?.setOnClickListener {
                exportButton.isEnabled = false
                exportAndShareDiagnosticsBundle(shareSubjectRes) { exported ->
                    if (exported) {
                        if (dialog.isShowing) {
                            dialog.dismiss()
                        }
                    } else if (dialog.isShowing) {
                        exportButton.isEnabled = true
                    }
                }
            }
        }
        dialog.show()
    }

    private fun exportAndShareDiagnosticsBundle(
        shareSubjectRes: Int,
        onCompleted: ((Boolean) -> Unit)? = null,
    ) {
        if (!diagnosticsExportInFlight.compareAndSet(false, true)) {
            return
        }
        val appContext = applicationContext
        startCaptureThread("luker-diagnostics-export") {
            val outcome = runCatching { LukerDiagnosticsExporter.exportTo(appContext) }
            diagnosticsExportInFlight.set(false)
            runOnUiThread {
                if (isFinishing || isDestroyed) {
                    return@runOnUiThread
                }
                outcome.onSuccess { export ->
                    val intent = Intent(export.intent).apply {
                        putExtra(Intent.EXTRA_SUBJECT, getString(shareSubjectRes))
                    }
                    startActivity(Intent.createChooser(intent, getString(R.string.diagnostics_export_bundle)))
                    Toast.makeText(
                        this,
                        getString(R.string.diagnostics_export_saved, export.zip.absolutePath),
                        Toast.LENGTH_LONG,
                    ).show()
                    onCompleted?.invoke(true)
                }.onFailure { t ->
                    Log.w(tag, "Failed to export diagnostics bundle", t)
                    Toast.makeText(
                        this,
                        getString(R.string.diagnostics_export_failed, t.message ?: t.javaClass.simpleName),
                        Toast.LENGTH_LONG,
                    ).show()
                    onCompleted?.invoke(false)
                }
            }
        }
    }

    private fun resolveReportFile(enriched: String, existingFile: File?): File? {
        if (existingFile != null && existingFile.isFile) {
            return existingFile
        }
        return writeFullReportFile(enriched)
    }

    private fun writeFullReportFile(enriched: String): File? {
        val target = File(filesDir, FULL_REPORT_FILE_NAME)
        val direct = runCatching { target.writeText(enriched, Charsets.UTF_8); target }.getOrNull()
        if (direct != null) return direct
        return runCatching {
            target.writeText("full report write failed: <see logcat>", Charsets.UTF_8)
            target
        }.getOrNull()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        if (this::dataLocationCoordinator.isInitialized) {
            dataLocationCoordinator.saveInstanceState(outState)
        }
    }

    override fun onDestroy() {
        if (this::dataLocationCoordinator.isInitialized) {
            dataLocationCoordinator.dismissDialogs(tearingDown = true)
        }
        LukerCdpCapture.setOnTraceStateChanged(null)
        (application as? LukerApplication)?.clearMemoryPressureListener(memoryPressureListener)
        cancelForceWebViewVisibleCallbacks()
        forcedWebViewVisibleActive = false
        clearMessageProgressNotificationInternal()
        backgroundKeepAliveEnabled = false
        generationActive = false
        val wasLocalElevated = localGenerationServiceElevated
        localGenerationServiceElevated = false
        if (isFinishing) {
            if (!LukerEndpointConfig.load(applicationContext).usesDefaultLocalRuntime) {
                LukerRuntimeForegroundService.stop(applicationContext)
                LukerEndpointStatusNotification.clear(applicationContext)
            } else if (wasLocalElevated) {
                LukerRuntimeForegroundService.start(
                    applicationContext,
                    remoteMode = false,
                    generationActive = false,
                )
            }
        }
        endpointDialog?.dismiss()
        endpointDialog = null
        popupDialog?.dismiss()
        popupDialog = null
        pendingPopupWebView?.destroy()
        pendingPopupWebView = null
        httpAuthDialog?.cancel()
        httpAuthDialog = null
        pendingFilePathCallback?.onReceiveValue(null)
        pendingFilePathCallback = null
        pendingWebPermissionRequest?.deny()
        pendingWebPermissionRequest = null
        pendingWebPermissionResources = null
        pendingSaveBytes = null
        pendingSaveMimeType = null
        pendingSaveFileName = null
        pendingApkDownloadId = null
        if (apkDownloadReceiverRegistered) {
            runCatching { unregisterReceiver(apkDownloadReceiver) }
            apkDownloadReceiverRegistered = false
        }
        revokePrivilegedBridge()
        removePublicBridgeScript?.invoke()
        removePublicBridgeScript = null
        super.onDestroy()
    }

    internal interface DocumentStartScriptRegistrar {
        fun isSupported(): Boolean
        fun register(webView: WebView, script: String, allowedOriginRules: Set<String>): () -> Unit
    }

    private object AndroidXDocumentStartScriptRegistrar : DocumentStartScriptRegistrar {
        override fun isSupported(): Boolean =
            WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)

        override fun register(
            webView: WebView,
            script: String,
            allowedOriginRules: Set<String>,
        ): () -> Unit {
            val handler = WebViewCompat.addDocumentStartJavaScript(webView, script, allowedOriginRules)
            return { handler.remove() }
        }
    }

    companion object {
        @Volatile
        internal var documentStartScriptRegistrar: DocumentStartScriptRegistrar =
            AndroidXDocumentStartScriptRegistrar

        internal fun resetDocumentStartScriptRegistrar() {
            documentStartScriptRegistrar = AndroidXDocumentStartScriptRegistrar
        }

        const val ACTION_OPEN_ENDPOINT_SETTINGS = "com.luker.app.action.OPEN_ENDPOINT_SETTINGS"
        const val ACTION_RELOAD_WEBVIEW = "com.luker.app.action.RELOAD_WEBVIEW"
        const val FULL_REPORT_FILE_NAME = "luker-last-crash-full-report.txt"
        private const val SERVER_READY_TOTAL_BUDGET_MS: Long = 240_000L
        private const val SERVER_READY_POLL_DELAY_MS: Long = 100L

        internal fun buildDataDirectoryBridgeJson(
            context: Context,
            selection: LukerEndpointConfig.Selection,
        ): String = LukerDataLocationBootGate.buildDataDirectoryBridgeJson(context, selection)

        internal fun buildDataDirectoryResultScript(
            restarting: Boolean = false,
            canceled: Boolean = false,
            error: String? = null,
        ): String = LukerDataLocationBootGate.buildDataDirectoryResultScript(restarting, canceled, error)

        internal fun decideBootAction(
            isLite: Boolean,
            usesDefaultLocalRuntime: Boolean,
            location: LukerDataLocation.ResolvedLocation,
            needsFirstRun: Boolean,
            pendingPickerFlow: LukerDataLocation.PendingPickerFlow?,
            hasPermissionForActiveRoot: Boolean,
            hasPermissionForPendingMoveTo: Boolean,
            hasExternalStoragePermission: Boolean,
            activeDirectoryStatus: DirectoryAccessStatus,
            activeDirectoryDetail: String? = null,
            canKeepPreviousOnPendingMove: Boolean = false,
        ): BootAction = LukerDataLocationBootGate.decideBootAction(
            isLite = isLite,
            usesDefaultLocalRuntime = usesDefaultLocalRuntime,
            location = location,
            needsFirstRun = needsFirstRun,
            pendingPickerFlow = pendingPickerFlow,
            hasPermissionForActiveRoot = hasPermissionForActiveRoot,
            hasPermissionForPendingMoveTo = hasPermissionForPendingMoveTo,
            hasExternalStoragePermission = hasExternalStoragePermission,
            activeDirectoryStatus = activeDirectoryStatus,
            activeDirectoryDetail = activeDirectoryDetail,
            canKeepPreviousOnPendingMove = canKeepPreviousOnPendingMove,
        )
    }

    private data class StreamRequest(
        val id: String,
        val url: String?,
        val method: String,
        val headers: Map<String, String>,
        val body: ByteArray?,
        val fileName: String,
        val mimeType: String,
        /**
         * When set, the request copies this local file instead of fetching
         * [url]. Capture artifacts are already on disk; streaming them back
         * through a local HTTP endpoint would only add a hop.
         */
        val localFile: File? = null,
        /**
         * Whether to remove [localFile] once SAF copy succeeds. Performance
         * traces stay in the capture directory (pruned by [LukerCdpCapture])
         * so a follow-up diagnostics bundle still includes the latest trace.
         */
        val deleteLocalFileOnSuccess: Boolean = true,
    )
}

/**
 * Streams [input] into [out], reporting progress every 200 KB or 250 ms and
 * once more when the copy ends. [totalLength] is the expected size, or any
 * value <= 0 when it is unknown. Returns the number of bytes copied.
 *
 * Shared by the HTTP stream download and the local-file download so both
 * produce the same progress notifications.
 */
internal fun copyWithProgress(
    input: InputStream,
    out: OutputStream,
    totalLength: Long,
    onProgress: (Long, Long) -> Unit,
): Long {
    val buffer = ByteArray(COPY_BUFFER_BYTES)
    var written = 0L
    var lastNotifyAtBytes = 0L
    var lastNotifyAtMs = System.currentTimeMillis()
    while (true) {
        val read = input.read(buffer)
        if (read <= 0) break
        out.write(buffer, 0, read)
        written += read
        val now = System.currentTimeMillis()
        if (written - lastNotifyAtBytes >= PROGRESS_NOTIFY_BYTES ||
            now - lastNotifyAtMs >= PROGRESS_NOTIFY_INTERVAL_MS
        ) {
            onProgress(written, totalLength)
            lastNotifyAtBytes = written
            lastNotifyAtMs = now
        }
    }
    out.flush()
    onProgress(written, totalLength)
    return written
}

private const val COPY_BUFFER_BYTES = 16384
private const val PROGRESS_NOTIFY_BYTES = 200L * 1024
private const val PROGRESS_NOTIFY_INTERVAL_MS = 250L
