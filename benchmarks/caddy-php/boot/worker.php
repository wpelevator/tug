<?php
// FrankenPHP worker mode: boot the whole application once, then serve requests from the same instance.
require __DIR__ . '/app.php';
ignore_user_abort(true);
$app = boot();
while (frankenphp_handle_request(static fn() => handle($app))) {
}
