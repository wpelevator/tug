<?php
// FrankenPHP worker mode: boot once, then serve many requests from the same PHP thread.
ignore_user_abort(true);
$handler = static function () {
    header('Content-Type: text/plain');
    header('Cache-Control: no-store');
    echo (new DateTimeImmutable('now', new DateTimeZone('UTC')))->format('Y-m-d\TH:i:s.u\Z'), "\n";
};
while (frankenphp_handle_request($handler)) {
}
