/* rootfast 常驻执行器：root 启动一次，App 通过 unix socket 发命令，避免每次 su。
 * daemon <rootfs> <sock> <uid> ; client <sock> <command...>
 */
#define _GNU_SOURCE
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <fcntl.h>
#include <errno.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <sys/mount.h>
#include <sys/stat.h>
#include <stdint.h>

static int rd(int fd, void *b, size_t n){ size_t o=0; while(o<n){ ssize_t r=read(fd,(char*)b+o,n-o); if(r<=0) return -1; o+=r;} return 0; }
static int wr(int fd, const void *b, size_t n){ size_t o=0; while(o<n){ ssize_t r=write(fd,(const char*)b+o,n-o); if(r<=0) return -1; o+=r;} return 0; }

static int daemon_main(const char *rootfs, const char *sock, int uid){
    char p[4096];
    snprintf(p,sizeof p,"%s/proc",rootfs); mount("proc",p,"proc",0,NULL);
    snprintf(p,sizeof p,"%s/sys",rootfs);  mount("sysfs",p,"sysfs",0,NULL);
    snprintf(p,sizeof p,"%s/dev",rootfs);  mount("/dev",p,"",MS_BIND,NULL);
    int s=socket(AF_UNIX,SOCK_STREAM,0); if(s<0){perror("socket");return 1;}
    struct sockaddr_un a={0}; a.sun_family=AF_UNIX; strncpy(a.sun_path,sock,sizeof(a.sun_path)-1);
    unlink(sock);
    if(bind(s,(struct sockaddr*)&a,sizeof a)<0){perror("bind");return 1;}
    chmod(sock,0666); listen(s,64);
    for(;;){
        int c=accept(s,NULL,NULL); if(c<0) continue;
        uint32_t len=0;
        if(rd(c,&len,4)<0 || len>65535){ close(c); continue; }
        char *cmd=malloc(len+1);
        if(!cmd || rd(c,cmd,len)<0){ close(c); continue; } cmd[len]=0;
        pid_t pid=fork();
        if(pid==0){
            close(s);
            dup2(c,0); dup2(c,1); dup2(c,2);
            if(chroot(rootfs)<0){ dprintf(2,"rootfastd: chroot: %s\n",strerror(errno)); _exit(126);}
            if(setgid(uid)<0||setuid(uid)<0){ dprintf(2,"rootfastd: setuid: %s\n",strerror(errno)); _exit(126);}
            chdir("/");
            const char *drop[] = {"CORTEX_IDS","CORTEX_ROOT","CORTEX_BECOME","LD_LIBRARY_PATH","SSL_CERT_FILE","SSL_CERT_DIR","NODE_EXTRA_CA_CERTS","REQUESTS_CA_BUNDLE","CURL_CA_BUNDLE","GODEBUG","LOCPATH","GCONV_PATH","ENV",NULL};
            for (int i=0; drop[i]; i++) unsetenv(drop[i]);
            setenv("PATH","/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",1);
            setenv("HOME","/root",1);
            setenv("LD_PRELOAD","/usr/lib/libjemalloc.so.2",1);
            execl("/bin/sh","sh","-c",cmd,(char*)NULL);
            dprintf(2,"rootfastd: exec: %s\n",strerror(errno)); _exit(127);
        }
        int st=0; waitpid(pid,&st,0);
        int code=WIFEXITED(st)?WEXITSTATUS(st):128+WTERMSIG(st);
        /* 子进程已经退出；但 stdout 已由子进程写进 c，父进程再发 4 字节状态 */
        int32_t c32=code; wr(c,&c32,4); close(c); free(cmd);
    }
}
static int client_run(const char *sockpath, const char *cmd){
    int s=socket(AF_UNIX,SOCK_STREAM,0); struct sockaddr_un a={0}; a.sun_family=AF_UNIX;
    strncpy(a.sun_path,sockpath,sizeof(a.sun_path)-1);
    if(connect(s,(struct sockaddr*)&a,sizeof a)<0) return 125;
    uint32_t len=strlen(cmd); wr(s,&len,4); wr(s,cmd,len);
    char buf[8192]; ssize_t r; int32_t st=-1;
    char *out=malloc(1<<20); size_t outn=0;
    while((r=read(s,buf,sizeof buf))>0){
        if(outn+(size_t)r > (1<<20)) { if(outn>4) write(1,out,outn-4); outn=0; }
        memcpy(out+outn,buf,r); outn+=(size_t)r;
    }
    if(outn>4) write(1,out,outn-4);
    if(outn>=4) memcpy(&st,out+outn-4,4);
    return (st>=0 && st<=255)?st:1;
}

static void shim_env(const char *lm, char *pathbuf, size_t n){
    char lib[4096], loader[4096], tmp[4096];
    snprintf(pathbuf,n,"%s/lib:%s",lm,lm);
    snprintf(lib,sizeof lib,"%s/lib",lm);
    snprintf(loader,sizeof loader,"%s/libexec/proot/loader",lm);
    snprintf(tmp,sizeof tmp,"%s/tmp",lm);
    setenv("LD_LIBRARY_PATH",pathbuf,1);
    setenv("PROOT_LOADER",loader,1);
    setenv("TMPDIR",tmp,1); setenv("PROOT_TMP_DIR",tmp,1);
    setenv("PATH","/bin:/usr/bin",1);
}

static int shim_main(int argc, char **argv){
    char exe[4096]; ssize_t n=readlink("/proc/self/exe",exe,sizeof exe-1);
    if(n<=0) return 127; exe[n]=0;
    char *slash=strrchr(exe,'/'); if(!slash) return 127; *slash=0;
    const char *lm=exe; /* exe is .../linux */
    char sock[4096]; snprintf(sock,sizeof sock,"%s/run/rootfastd.sock",lm);
    int have_c = argc>=3 && strcmp(argv[1],"-c")==0;
    struct stat st;
    if(have_c && stat(sock,&st)==0 && S_ISSOCK(st.st_mode)){
        int rc=client_run(sock,argv[2]);
        if(rc!=125) return rc;
    }
    /* proot fallback */
    char pp[4096]; snprintf(pp,sizeof pp,"%s/proot",lm);
    char ready[4096]; snprintf(ready,sizeof ready,"%s/.ready",lm);
    if(access(pp,X_OK)==0 && access(ready,F_OK)==0){
        char libpath[9000]; shim_env(lm,libpath,sizeof libpath);
        char rootfs[4096]; snprintf(rootfs,sizeof rootfs,"%s/rootfs",lm);
        char files[4096]; snprintf(files,sizeof files,"%s/..",lm);
        if(have_c) execl(pp,"proot","-r",rootfs,"-w","/","-b","/dev","-b","/proc","-b","/sys","-b","/sdcard","-b","/storage","-b",files,"/bin/busybox","sh","-c",argv[2],(char*)NULL);
        else execv(pp,argv);
        return 127;
    }
    execv("/system/bin/sh",argv);
    return 127;
}

int main(int argc,char**argv){
    const char *base = strrchr(argv[0],'/'); base = base?base+1:argv[0];
    if(strcmp(base,"bash")==0 || strcmp(base,"sh")==0 || strncmp(argv[0],"bash",4)==0) return shim_main(argc,argv);
    if(argc>=5 && strcmp(argv[1],"daemon")==0) return daemon_main(argv[2],argv[3],atoi(argv[4]));
    if(argc>=4 && strcmp(argv[1],"client")==0){
        size_t n=0; for(int i=3;i<argc;i++) n+=strlen(argv[i])+1;
        char *cmd=malloc(n+2); cmd[0]=0;
        for(int i=3;i<argc;i++){ strcat(cmd,argv[i]); if(i+1<argc) strcat(cmd," "); }
        return client_run(argv[2],cmd);
    }
    fprintf(stderr,"usage\n"); return 2;
}
