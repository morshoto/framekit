// Anonymous loopback XPC. No service registration, application or native editor.
#include <stdlib.h>
#include <dispatch/dispatch.h>
#include <stdio.h>
#include <fcntl.h>
#include <unistd.h>
#include <xpc/xpc.h>

static void check(bool success) {
    if (!success) exit(1);
}

static void wait_for(dispatch_semaphore_t signal) {
    check(dispatch_semaphore_wait(signal, dispatch_time(DISPATCH_TIME_NOW, 10 * NSEC_PER_SEC)) == 0);
}

int main(void) {
    dispatch_semaphore_t accepted = dispatch_semaphore_create(0);
    dispatch_semaphore_t invalid = dispatch_semaphore_create(0);
    dispatch_semaphore_t proceed = dispatch_semaphore_create(0);
    dispatch_semaphore_t done = dispatch_semaphore_create(0);
    xpc_connection_t listener = xpc_connection_create(NULL, NULL);
    xpc_connection_set_event_handler(listener, ^(xpc_object_t peer) {
        if (xpc_get_type(peer) != XPC_TYPE_CONNECTION) return;
        xpc_retain(peer);
        xpc_connection_set_event_handler(peer, ^(xpc_object_t request) {
            if (xpc_get_type(request) != XPC_TYPE_DICTIONARY) return;
            bool consume = xpc_dictionary_get_bool(request, "consume");
            int fd = xpc_dictionary_dup_fd(request, "payload");
            check(fd >= 0);
            dispatch_async(dispatch_get_global_queue(QOS_CLASS_DEFAULT, 0), ^{
                dispatch_semaphore_signal(accepted);
                wait_for(proceed);
                if (consume) {
                    char byte;
                    check(pread(fd, &byte, 1, 0) == 1);
                    FILE *out = fopen("effect", "wx");
                    check(out && fputc(byte, out) >= 0 && fclose(out) == 0);
                }
                close(fd);
                dispatch_semaphore_signal(done);
            });
        });
        xpc_connection_resume(peer);
    });
    xpc_connection_resume(listener);
    xpc_endpoint_t endpoint = xpc_endpoint_create(listener);
    xpc_connection_t client = xpc_connection_create_from_endpoint(endpoint);
    xpc_connection_set_event_handler(client, ^(xpc_object_t event) {
        if (event == XPC_ERROR_CONNECTION_INVALID) dispatch_semaphore_signal(invalid);
    });
    xpc_connection_resume(client);
    xpc_object_t request = xpc_dictionary_create(NULL, NULL, 0);
    xpc_dictionary_set_bool(request, "consume", getchar() == '1');
    int fd = open("input", O_RDONLY);
    check(fd >= 0);
    xpc_dictionary_set_fd(request, "payload", fd);
    close(fd);
    xpc_connection_send_message(client, request);
    wait_for(accepted);
    xpc_connection_cancel(client);
    wait_for(invalid);
    puts("invalid");
    fflush(stdout);
    check(getchar() == '!');
    dispatch_semaphore_signal(proceed);
    wait_for(done);
    return 0;
}
