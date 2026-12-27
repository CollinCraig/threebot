#if SWIFT_PACKAGE
import ThreebotCore
#endif

/// Fields quick compose wants that ThreebotCore does not read yet. The next commit reads them itself.
extension BotSummary {
    var shape: String? { nil }
    var color: String? { nil }
    var picture: String? { nil }
    var mainThreadId: String? { nil }
    var environmentId: String? { nil }
}
